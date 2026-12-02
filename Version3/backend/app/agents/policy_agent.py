from .common import AgentResult, load_prompt
from ..policy_retrieval import retrieve_policies


def run(question: str, customer_id: int) -> AgentResult:
    del customer_id
    documents = retrieve_policies(question)
    if documents:
        context = "\n".join(
            f"Policy: {document['topic']}. {document['details']}"
            for document in documents
        )
    else:
        context = "No matching policy document was found. Ask the customer to clarify their question."
    sources = [
        {
            "type": "policy",
            "id": str(document["id"]),
            "title": document["topic"].title(),
            "score": document["score"],
        }
        for document in documents
    ]
    return AgentResult("policy", context, load_prompt("policy"), sources)
