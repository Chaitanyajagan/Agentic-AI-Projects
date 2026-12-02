from .common import AgentResult, load_prompt


def run(question: str, customer_id: int) -> AgentResult:
    del question, customer_id
    context = (
        "This demo store does not calculate loyalty balances yet. Do not invent a points "
        "balance; explain that rewards information is not available in this demo."
    )
    return AgentResult("loyalty", context, load_prompt("loyalty"))
