import re

from .common import AgentResult, load_prompt
from ..database import connect


def run(question: str, customer_id: int) -> AgentResult:
    requested_id = re.search(r"\b(?:order\s*#?\s*)(\d+)\b", question, re.I)
    with connect() as connection:
        if requested_id:
            order = connection.execute(
                """
                SELECT id, status, order_date, total FROM orders
                WHERE id = ? AND customer_id = ?
                """,
                (int(requested_id.group(1)), customer_id),
            ).fetchone()
        else:
            order = connection.execute(
                """
                SELECT id, status, order_date, total FROM orders
                WHERE customer_id = ? ORDER BY order_date DESC, id DESC LIMIT 1
                """,
                (customer_id,),
            ).fetchone()

    if order is None:
        context = "No matching order was found for this signed-in customer."
        sources = []
    else:
        context = (
            f"Order #{order['id']}: status {order['status']}, placed {order['order_date']}, "
            f"total ${order['total']:.2f}."
        )
        sources = [{"type": "order", "id": str(order["id"]), "title": f"Order #{order['id']}"}]
    return AgentResult("order", context, load_prompt("order"), sources)
