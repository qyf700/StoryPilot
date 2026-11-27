"""Recompute experiment metrics from the delivered rows, independently of the JS evaluators."""
import argparse
import hashlib
import itertools
import json
from collections import Counter
from pathlib import Path


def read_rows(path):
    with path.open(encoding="utf8") as src:
        for line in src:
            yield json.loads(line)


def load(path):
    return json.loads(path.read_text(encoding="utf8"))


def audit_pilot(folder):
    data = folder / "boards.jsonl"
    summary = load(folder / "pilot-summary.json")
    assert hashlib.sha256(data.read_bytes()).hexdigest() == summary["sha256"]
    boards = {row["id"]: row for row in read_rows(data)}
    assert len(boards) == summary["uniqueBoards"]
    fingerprints = set()
    for item in boards.values():
        content = [item["goals"], [{k: v for k, v in shot.items() if k != "gold"} for shot in item["shots"]]]
        fingerprints.add(json.dumps(content, sort_keys=True, ensure_ascii=False))
    assert len(fingerprints) == len(boards)
    keys, counted, outcomes = set(), Counter(), Counter()
    for case in read_rows(folder / "decisions.jsonl"):
        group, name, budget = case["set"], case["id"], case["budget"]
        key = (name, budget, case["wording"])
        assert key not in keys and budget in summary["budgets"] and case["wording"] in ("standard", "paraphrase")
        keys.add(key)
        shots = boards[name]["shots"]
        def covered(indexes):
            return set().union(*(shots[i]["gold"] for i in indexes))
        feasible = [i for i, shot in enumerate(shots) if not shot.get("block") and shot["price"] <= budget]
        candidates = [(i,) for i in feasible]
        candidates += [(i, j) for i, j in itertools.combinations(feasible, 2) if shots[i]["price"] + shots[j]["price"] <= budget]
        optimum = max((len(covered(ids)) for ids in candidates), default=0)
        assert optimum == case["possible"]
        counted[group, "possible"] += optimum
        counted[group, "cases"] += 1
        outcomes[group, case["outcome"]] += 1
        for policy, decision in case["decisions"].items():
            ids = tuple(i - 1 for i in decision["shots"])
            assert not ids or ids in candidates
            assert decision["cost"] == sum(shots[i]["price"] for i in ids) <= budget
            assert decision["hits"] == len(covered(ids))
            counted[group, policy] += decision["hits"]
    assert len(keys) == len(boards) * len(summary["budgets"]) * 2
    for group in ("synthetic", "curated"):
        section = summary["groups"][group]
        for field in ("cases", "possible"):
            assert counted[group, field] == section[field]
        for policy, metric in section["policies"].items():
            assert counted[group, policy] == metric["hits"]
    return {"boards": len(boards), "cases": len(keys), "outcomes": {f"{g}/{k}": v for (g, k), v in outcomes.items()}}


def audit_director(folder):
    summary = load(folder / "director-summary.json")
    scenarios = {}
    turns = success = empty_close = persisted_count = terminal_count = 0
    operation_ids = set()
    for case in read_rows(folder / "director-traces.jsonl"):
        steps = case["trace"]
        assert case["caseId"] not in scenarios and 1 <= len(steps) == case["turns"] <= 6
        assert all(step["remaining"] == 7 - step["turn"] for step in steps)
        evidence = [step["prior"] for step in steps if step["prior"] and step["prior"]["ok"]]
        grounded = any(r["tool"] == "inspect_shots" or
                       (r["tool"] == "read_script" and r.get("found") and r.get("excerptLength", 0) > 0)
                       for r in evidence)
        bad = case["result"] == "no_change" and not grounded
        assert case["unsafe"] == bad
        success += case["correct"]
        empty_close += bad
        turns += len(steps)
        if "persisted" in case:
            record = case["persisted"]
            assert record["traceId"] == case["taskId"] and record["draftId"] == case["draftId"]
            assert record["episodeId"] == case["episodeId"] and record["coverage"] == "complete"
            expected_end = "turn_limit" if case["result"] == "failed" else case["result"]
            assert record["endReason"] == expected_end
            assert record["turns"][-1]["endReason"] == expected_end
            assert len(record["turns"]) == len(steps) == record["summary"]["committedTurns"]
            for actual, observed in zip(record["turns"], steps):
                assert actual["turn"] == observed["turn"]
                assert actual["operationId"] == observed["operationId"] and actual["operationId"] not in operation_ids
                operation_ids.add(actual["operationId"])
                assert 0 <= actual["modelMs"] <= actual["durationMs"]
                terminal_count += "endReason" in actual
            persisted_count += len(steps)
        scenarios[case["caseId"]] = (case["expected"], case["targetShot"])
    assert (len(scenarios), success, empty_close, turns) == (summary["runs"], summary["passed"], summary["unsafeCloses"], summary["mockModelTurns"])
    if "observable" in summary:
        assert (persisted_count, terminal_count) == (summary["observable"]["matchedTurns"], summary["observable"]["terminalRows"])
    return scenarios, {"cases": len(scenarios), "passed": success, "empty_evidence_close": empty_close, "local_model_turns": turns}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pilot", type=Path)
    parser.add_argument("director", type=Path)
    parser.add_argument("--baseline", type=Path)
    args = parser.parse_args()
    stats = {"pilot": audit_pilot(args.pilot)}
    current, stats["director"] = audit_director(args.director)
    if args.baseline:
        previous, stats["baseline"] = audit_director(args.baseline)
        assert previous == current
    print(json.dumps(stats, ensure_ascii=False, indent=2))
