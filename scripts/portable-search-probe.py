import json
import subprocess
import sys


def request(process, method, params, request_id=None):
    message = {"jsonrpc": "2.0", "method": method, "params": params}
    if request_id is not None:
        message["id"] = request_id
    process.stdin.write(json.dumps(message) + "\n")
    process.stdin.flush()
    if request_id is None:
        return
    for line in process.stdout:
        reply = json.loads(line)
        if reply.get("id") == request_id:
            return reply["result"]
    raise RuntimeError("Memory server closed before replying")


def probe(process):
    request(process, "initialize", {
        "protocolVersion": "2025-11-25",
        "clientInfo": {"name": "search-probe", "version": "1.0.0"},
        "capabilities": {},
    }, 1)
    request(process, "notifications/initialized", {})
    tools = request(process, "tools/list", {}, 2)["tools"]
    if [tool["name"] for tool in tools] != ["search_nodes"]:
        raise RuntimeError("Expected a search-only server")
    results = []
    for index, arguments in enumerate(json.load(sys.stdin), 3):
        answer = request(process, "tools/call", {"name": "search_nodes", "arguments": arguments}, index)
        if answer.get("isError"):
            results.append({"error": answer["content"]})
        else:
            graph = answer["structuredContent"]
            if json.loads(answer["content"][0]["text"]) != graph:
                raise RuntimeError("Inconsistent search response")
            results.append(graph)
    return results


with subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf-8") as server:
    try:
        result = probe(server)
    finally:
        server.stdin.close()
        server.wait(timeout=10)
    if server.returncode:
        raise RuntimeError("Search process failed")
    print(json.dumps(result))
