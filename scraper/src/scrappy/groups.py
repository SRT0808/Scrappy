"""Deliver durable group claims without replaying ambiguous receipts."""

import os
from urllib.parse import urlsplit, urlencode
from decimal import Decimal

from scrappy.notifications import deliver


def _group_payload(event, base):
    snapshot = event["snapshot"]
    offer = snapshot["offer"]
    currency = "S/" if snapshot["currency"] == "PEN" else snapshot["currency"]
    money = lambda amount: f"{currency} {Decimal(str(amount)):,.2f}"
    if snapshot.get("target_type") == "historical_low":
        hist = snapshot.get("historical") if isinstance(snapshot.get("historical"), dict) else {}
        hist_min = snapshot.get("historical_min") if snapshot.get("historical_min") is not None else hist.get("historical_min")
        hist_median = snapshot.get("historical_median") if snapshot.get("historical_median") is not None else hist.get("historical_median")
        if event["kind"] == "dropped_further":
            title = f"📉 Nuevo mínimo histórico: {snapshot['name']}"
            summary = f"{offer['domain']}: {money(snapshot['price'])} (bajó aún más en mínimo histórico)"
        else:
            broke = hist_min is not None and Decimal(str(snapshot["price"])) < Decimal(str(hist_min))
            verb = "rompió su mínimo histórico" if broke else "alcanzó su mínimo histórico"
            title = f"🔥 Mínimo histórico: {snapshot['name']}"
            summary = f"{offer['domain']}: {money(snapshot['price'])} ({verb})"
        details = [f"meta {money(snapshot['target'])}"]
        if hist_min is not None:
            details.append(f"mínimo previo {money(hist_min)}")
        if hist_median is not None:
            details.append(f"precio típico {money(hist_median)}")
        message = (
            f"{summary} · {' · '.join(details)}. "
            f"Lectura: {offer['checked_at']}. Más barata entre las opciones verificadas. "
            f"Tiendas excluidas: {snapshot['excluded']}. Tienda: {offer['url']}"
        )
    else:
        title_prefix = "📉 Bajó aún más" if event["kind"] == "dropped_further" else "🔥 Meta alcanzada"
        title = f"{title_prefix}: {snapshot['name']}"
        message = (
            f"{offer['domain']}: {money(snapshot['price'])} · meta {money(snapshot['target'])}. "
            f"Lectura: {offer['checked_at']}. Más barata entre las opciones verificadas. "
            f"Tiendas excluidas: {snapshot['excluded']}. Tienda: {offer['url']}"
        )
    return {
        "title": title,
        "message": message,
        "priority": 4,
        "tags": ["moneybag"],
        "click": f"{base}/?{urlencode({'group': event['group_id'], 'group_event': event['id']})}",
    }


def process_product_groups(database, checked_at, *, notify=deliver):
    base = os.environ.get("PURCHASE_APP_ORIGIN", "").strip().rstrip("/")
    parsed = urlsplit(base)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.query or parsed.fragment:
        raise ValueError("PURCHASE_APP_ORIGIN debe ser una URL HTTPS válida para los avisos de grupos.")
    failed = False
    for event in database.claim_product_group_events():
        offer = event["snapshot"]["offer"]
        payload = _group_payload(event, base)
        try:
            sent = notify(database, None, event["kind"], payload, checked_at,
                          audit_context={"group_id": event["group_id"], "group_event_id": event["id"],
                                         "group_version": event["version"], "offer": offer})
            database.finish_product_group_event(event["id"], sent)
            failed |= not sent
        except Exception:
            # The claim already advanced state; no automatic duplicate delivery.
            failed = True
    if failed:
        raise RuntimeError("Aviso de grupo sin entrega confirmada; consulta el historial.")
