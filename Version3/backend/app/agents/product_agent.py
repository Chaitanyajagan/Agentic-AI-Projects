import re

from .common import AgentResult, load_prompt
from ..database import connect


_IGNORED_TERMS = {"product", "price", "stock", "available", "recommend"}


def run(question: str, customer_id: int) -> AgentResult:
    del customer_id
    terms = [
        term for term in re.findall(r"[a-zA-Z]{4,}", question.lower())
        if term not in _IGNORED_TERMS
    ]
    with connect() as connection:
        products = connection.execute(
            "SELECT id, name, category, price, stock FROM products ORDER BY id LIMIT 1000"
        ).fetchall()
    matches = [
        product for product in products
        if not terms
        or any(
            term in product["name"].lower() or term in product["category"].lower()
            for term in terms
        )
    ][:5]
    if not matches:
        context = "No direct product match was found in the catalog."
        sources = []
    else:
        context = "Catalog matches: " + "; ".join(
            f"{item['name']} ({item['category']}) ${item['price']:.2f}, "
            f"{item['stock']} in stock"
            for item in matches
        )
        sources = [
            {"type": "product", "id": str(item["id"]), "title": item["name"]}
            for item in matches
        ]
    return AgentResult("product", context, load_prompt("product"), sources)
