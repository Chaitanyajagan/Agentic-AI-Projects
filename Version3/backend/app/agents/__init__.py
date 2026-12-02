from . import loyalty_agent, order_agent, policy_agent, product_agent, returns_agent

AGENT_MODULES = {
    "order": order_agent,
    "product": product_agent,
    "returns": returns_agent,
    "loyalty": loyalty_agent,
    "policy": policy_agent,
}


def run_specialist(agent_name: str, question: str, customer_id: int):
    return AGENT_MODULES[agent_name].run(question, customer_id)
