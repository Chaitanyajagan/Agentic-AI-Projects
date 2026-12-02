from .common import AgentResult, load_prompt
from ..policy_retrieval import retrieve_policies


def run(question: str, customer_id: int) -> AgentResult:
    del customer_id
    documents = retrieve_policies(question, topics=("returns", "refunds"))
    if documents:
        context = "\n".join(
            f"Policy: {document['topic']}. {document['details']}"
            for document in documents
        )
    else:
        context = "No directly matching return or refund policy document was found."
    sources = [
        {
            "type": "policy",
            "id": str(document["id"]),
            "title": document["topic"].title(),
            "score": document["score"],
        }
        for document in documents
    ]
    return AgentResult("returns", context, load_prompt("returns"), sources)
