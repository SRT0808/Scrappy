"""Decimal target thresholds, hysteresis and confirmed-delivery alert state."""

from dataclasses import dataclass
from datetime import datetime, timedelta
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP

from scrappy.notifications import deliver

DEFAULT_LEARNING_DAYS = 14
VALID_LEARNING_DAYS = frozenset({7, 14, 30, 60})
MIN_HISTORICAL_CHECKS = 10


@dataclass(frozen=True)
class HistoricalStats:
    learning_days: int
    valid_checks: int
    elapsed: timedelta
    mature: bool
    historical_min: Decimal | None = None
    historical_median: Decimal | None = None
    effective_target: Decimal | None = None


def _parse_timestamp(value):
    if isinstance(value, datetime):
        return value
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def _decimal_median(values):
    ordered = sorted(values)
    count = len(ordered)
    mid = count // 2
    if count % 2 == 1:
        return ordered[mid]
    return (ordered[mid - 1] + ordered[mid]) / Decimal("2")


def evaluate_historical_low(product, prior_checks, checked_at, *, prior_before=None):
    raw_days = product.get("learning_days")
    learning_days = int(raw_days) if raw_days is not None else DEFAULT_LEARNING_DAYS
    if learning_days not in VALID_LEARNING_DAYS:
        learning_days = DEFAULT_LEARNING_DAYS
    cutoff = prior_before or checked_at
    currency = product.get("currency")
    prices = []
    earliest = None
    for row in prior_checks or ():
        if "ok" in row and row["ok"] is not True:
            continue
        if "currency" in row and currency and row["currency"] != currency:
            continue
        raw_price = row.get("price")
        raw_checked_at = row.get("checked_at")
        if raw_price is None or raw_checked_at is None:
            continue
        try:
            amount = Decimal(str(raw_price))
        except (InvalidOperation, ValueError):
            continue
        if not amount.is_finite() or amount < 0:
            continue
        timestamp = _parse_timestamp(raw_checked_at)
        if timestamp >= cutoff:
            continue
        prices.append(amount)
        if earliest is None or timestamp < earliest:
            earliest = timestamp
    valid_checks = len(prices)
    elapsed = (checked_at - earliest) if earliest is not None else timedelta(0)
    mature = valid_checks >= MIN_HISTORICAL_CHECKS and elapsed >= timedelta(days=learning_days)
    if not prices:
        return HistoricalStats(learning_days=learning_days, valid_checks=0, elapsed=timedelta(0), mature=False)
    historical_min = min(prices)
    historical_median = _decimal_median(prices)
    effective_target = None
    if mature:
        anti_noise_cap = (historical_median * Decimal("0.95")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        effective_target = min(historical_min, anti_noise_cap)
    return HistoricalStats(
        learning_days=learning_days,
        valid_checks=valid_checks,
        elapsed=elapsed,
        mature=mature,
        historical_min=historical_min,
        historical_median=historical_median,
        effective_target=effective_target,
    )


def target_price(product, *, historical=None):
    if product["target_type"] == "price":
        return Decimal(str(product["target_price"]))
    if product["target_type"] == "historical_low":
        return historical.effective_target if (historical and historical.mature) else None
    reference = Decimal(str(product["reference_price"]))
    percent = Decimal(str(product["target_percent"]))
    return reference * (1 - percent / 100)


def goal_event(product, price, *, alert_allowed=True, historical=None):
    target = target_price(product, historical=historical)
    if target is None:
        return None
    if product["alert_state"] == "triggered":
        if price > target * Decimal("1.03"):
            return "rearm"
        previous = product["last_alert_price"]
        if alert_allowed and price <= target and previous is not None and price <= Decimal(str(previous)) * Decimal("0.95"):
            return "dropped_further"
    elif alert_allowed and price <= target:
        return "goal_reached"
    return None


def money(product, price):
    currency = "S/" if product["currency"] == "PEN" else product["currency"]
    return f"{currency} {price:,.2f}"


def notification_payload(kind, product, price=None, *, historical=None):
    name = product.get("name") or product["domain"]
    title = name
    if kind == "goal_reached":
        if product.get("target_type") == "historical_low" and historical is not None:
            broke = price < historical.historical_min
            verb = "rompió su mínimo histórico" if broke else "igualó su mínimo histórico"
            title = f"🔥 Mínimo histórico: {name}"
            message = (
                f"Ahora {money(product, price)} ({verb}) · "
                f"mínimo previo {money(product, historical.historical_min)} · "
                f"precio típico {money(product, historical.historical_median)}"
            )
            reference = Decimal(str(product["reference_price"])) if product.get("reference_price") is not None else None
            if reference and reference > 0:
                discount = (reference - price) / reference * 100
                message += f" · −{discount:.0f}% vs referencia {money(product, reference)}"
        else:
            title = f"🔥 {name}"
            reference = Decimal(str(product["reference_price"])) if product.get("reference_price") is not None else None
            message = f"Ahora {money(product, price)} · tu meta {money(product, target_price(product))}"
            if reference and reference > 0:
                discount = (reference - price) / reference * 100
                message += f" · −{discount:.0f}% vs referencia {money(product, reference)}"
    elif kind == "dropped_further":
        if product.get("target_type") == "historical_low" and historical is not None:
            title = f"📉 Nuevo mínimo histórico: {name}"
            message = (
                f"📉 {name} bajó aún más y rompió su mínimo histórico: {money(product, price)} "
                f"(antes {money(product, Decimal(str(product['last_alert_price'])))}) · "
                f"mínimo previo {money(product, historical.historical_min)} · "
                f"precio típico {money(product, historical.historical_median)}"
            )
        else:
            message = f"📉 {name} bajó aún más: {money(product, price)} (antes {money(product, Decimal(str(product['last_alert_price'])))})"
            title = f"📉 {name} bajó aún más"
    elif kind == "extraction_failed":
        message = f"⚠️ No pude leer {name}. Revísalo en Scrappy."
    else:
        message = f"🤔 Precio raro en {name}: {money(product, price)}"
        if product.get("last_price") is not None:
            message += f" (antes {money(product, Decimal(str(product['last_price'])))})"
        message += ". Verificando."
    return {"title": title, "message": message, "priority": 4 if kind in ("goal_reached", "dropped_further") else 3,
            "tags": ["moneybag"] if kind in ("goal_reached", "dropped_further") else ["warning"], "click": product["url"]}


def process_alerts(database, product, result, checked_at, *, notify=deliver, suspicious_price=None, prior_before=None):
    """Called only after save_review succeeds; goal state excludes read errors."""
    if suspicious_price is not None:
        notify(database, product["id"], "suspicious_change", notification_payload("suspicious_change", product, suspicious_price), checked_at)
    if not result.accepted:
        if product["consecutive_failures"] + 1 < 3:
            return
        recent = database.last_failure_notification(product)
        if recent and checked_at - datetime.fromisoformat(recent["sent_at"].replace("Z", "+00:00")) < timedelta(days=7):
            return
        notify(database, product["id"], "extraction_failed", notification_payload("extraction_failed", product), checked_at)
        return
    price = result.reading.price
    if database.has_product_group(product["id"]):
        return
    historical = None
    if product.get("target_type") == "historical_low":
        cutoff = prior_before or checked_at
        prior_checks = database.prior_price_checks(product["id"], product["currency"], cutoff)
        historical = evaluate_historical_low(product, prior_checks, checked_at, prior_before=cutoff)
    event = goal_event(product, price, alert_allowed=result.alert_allowed, historical=historical)
    if event == "rearm":
        database.save_alert_state(product, checked_at, {"alert_state": "armed"})
    elif event:
        token = database.begin_product_goal_delivery(product["id"], checked_at)
        if not token:
            return
        try:
            if notify(database, product["id"], event, notification_payload(event, product, price, historical=historical), checked_at):
                database.save_alert_state(product, checked_at, {
                    "alert_state": "triggered", "last_alert_price": str(price), "last_alert_at": checked_at.isoformat(),
                }, delivery_token=token)
        finally:
            database.finish_product_goal_delivery(product["id"], token)
