"""Trains the v2 matcher from exported features. Never opens evaluation/v2 or .local/eval-v2.

  python ml/train2.py [--data .local/ml2] [--output models/matcher-v2.json]

Four rankers compete on the selection ledgers. Two further models then read the
ranked pool: one for "is the first invoice right" and one for "is there an
invoice at all". They are fitted on calibration ledgers; the acceptance limit
comes from threshold ledgers.
"""
import argparse, hashlib, json, platform, subprocess, time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import sklearn
import xgboost as xgb
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

SEED = 20261224
sha = lambda b: hashlib.sha256(b).hexdigest()


class Split:
    def __init__(self, directory, role, width, files):
        raw, meta = (directory / f"{role}.f32").read_bytes(), (directory / f"{role}.json").read_bytes()
        assert sha(raw) == files[f"{role}.f32"] and sha(meta) == files[f"{role}.json"], f"{role} changed since export"
        meta = json.loads(meta)
        self.x = np.frombuffer(raw, dtype=np.float32).reshape(-1, width)
        self.y = np.asarray(meta["y"])
        self.n = np.asarray([g["n"] for g in meta["groups"]])
        self.valid = np.asarray([g["valid"] for g in meta["groups"]])
        self.kind = np.asarray([g["kind"] for g in meta["groups"]])
        self.size = np.asarray([g["size"] for g in meta["groups"]])
        self.start = np.concatenate([[0], np.cumsum(self.n)[:-1]])
        self.qid = np.repeat(np.arange(len(self.n)), self.n)


def ranked(split, scores, names):
    """Per payment: whether the first is right, and the context row (same definition as context() in features.ts)."""
    col = {n: i for i, n in enumerate(names)}
    right, rows, keep = np.zeros(len(split.n), bool), [], []
    for g, (s, n) in enumerate(zip(split.start, split.n)):
        if not n:
            continue
        v, x = scores[s:s + n], split.x[s:s + n]
        order = np.argsort(-v, kind="stable")
        t = order[0]
        right[g] = split.y[s + t] == 1
        f = lambda name: x[t, col[name]]
        rows.append([v[t], v[t] - v[order[1]] if n > 1 else 10, n, f("reference_missing"), f("reference_has_digits"), f("customer_given"), x[:, col["stretch_similarity"]].max(), f("stretch_similarity"), f("stretch_lead"), f("whole_similarity"), f("amount_exact"), f("exact_rivals"), f("amount_gap_ratio"), f("days_since_invoice"), f("crowd_log"), f("another_is_exact"), f("named_but_other_exact"), f("names_excluded"), f("names_excluded_lead")])
        keep.append(g)
    return right, np.asarray(rows, dtype=np.float32), np.asarray(keep)


def top1(split, scores, names):
    right, _, _ = ranked(split, scores, names)
    return float(right[split.valid].mean())


def linear(p):
    s, m = p.steps[0][1], p.steps[1][1]
    w = m.coef_[0] / s.scale_
    return {"kind": "linear", "coefficients": w.tolist(), "intercept": float(m.intercept_[0] - np.dot(w, s.mean_))}


def trees(model):
    out = []
    for text in model.get_booster().get_dump(dump_format="json"):
        nodes, stack = {}, [json.loads(text)]
        while stack:
            node = stack.pop(); nodes[node["nodeid"]] = node; stack.extend(node.get("children", []))
        t = {k: [0] * (max(nodes) + 1) for k in ["feature", "threshold", "left", "right", "value"]}
        for i, node in nodes.items():
            if "leaf" in node: t["feature"][i], t["value"][i] = -1, node["leaf"]
            else: t["feature"][i], t["threshold"][i], t["left"][i], t["right"][i] = int(node["split"][1:]), node["split_condition"], node["yes"], node["no"]
        out.append(t)
    return {"kind": "boosted", "trees": out}


def lower(correct, n, z=1.645):
    p, d = correct / n, 1 + z * z / n
    return (p + z * z / (2 * n) - z * np.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d


def limit(probability, right, payments, target):
    """Most coverage whose precision is at least the target with 95% one-sided confidence."""
    order = np.argsort(-probability, kind="stable"); p, c = probability[order], np.cumsum(right[order])
    best = {"target": target, "threshold": 1.01, "accepted": 0, "precision": None, "coverage": 0.0}
    for i in range(99, len(p)):
        if i + 1 < len(p) and p[i + 1] == p[i]: continue
        if lower(c[i], i + 1) >= target: best = {"target": target, "threshold": float(p[i]), "accepted": i + 1, "precision": float(c[i] / (i + 1)), "coverage": (i + 1) / payments}
    return best


SIZES = {"up to 300 invoices": (0, 300), "600 to 1,500": (301, 1500), "6,000": (1501, 10**9)}


def everywhere(probability, right, size, all_sizes, target):
    """One limit that reaches the target in every ledger-size group, not just on average."""
    groups = {}
    for name, (lo, hi) in SIZES.items():
        k = (size >= lo) & (size <= hi)
        groups[name] = limit(probability[k], right[k], int(((all_sizes >= lo) & (all_sizes <= hi)).sum()), target)
    t = max(g["threshold"] for g in groups.values())
    taken = probability >= t
    return {"target": target, "threshold": t, "accepted": int(taken.sum()), "precision": float(right[taken].mean()) if taken.any() else None, "coverage": float(taken.sum() / len(all_sizes)), "groups": groups}


def main():
    a = argparse.ArgumentParser(); a.add_argument("--data", default=".local/ml2"); a.add_argument("--output", default="models/matcher-v2.json"); a = a.parse_args()
    d = Path(a.data); manifest = json.loads((d / "manifest.json").read_text()); names = manifest["features"]; began = time.time()
    S = {r: Split(d, r, len(names), manifest["files"]) for r in ["train", "selection", "calibration", "threshold"]}
    t = S["train"]
    # Payments whose invoice is not in the pool teach a ranker nothing about order.
    common = dict(tree_method="hist", n_jobs=8, random_state=SEED, base_score=0.5)
    trials, fitted = [], {}
    logistic = make_pipeline(StandardScaler(), LogisticRegression(C=1, max_iter=3000)).fit(t.x, t.y)
    fitted["logistic"] = (logistic, logistic.decision_function, top1(S["selection"], logistic.decision_function(S["selection"].x), names))
    trials.append({"model": "logistic", "selection_top1": fitted["logistic"][2]})
    for objective in ["binary:logistic", "rank:pairwise", "rank:ndcg"]:
        for depth, trees_n, rate in [(4, 250, 0.08), (6, 250, 0.06), (7, 400, 0.04)]:
            kw = dict(common, objective=objective, max_depth=depth, n_estimators=trees_n, learning_rate=rate, subsample=0.8, colsample_bytree=0.8, min_child_weight=4)
            if objective == "binary:logistic": m = xgb.XGBClassifier(**kw).fit(t.x, t.y)
            else: m = xgb.XGBRanker(**dict(kw, lambdarank_pair_method="topk", lambdarank_num_pair_per_sample=8)).fit(t.x, t.y, qid=t.qid)
            predict = lambda x, m=m: m.get_booster().predict(xgb.DMatrix(x), output_margin=True)
            score = top1(S["selection"], predict(S["selection"].x), names)
            trials.append({"model": objective, "depth": depth, "trees": trees_n, "rate": rate, "selection_top1": score}); print(trials[-1], flush=True)
            key = objective.replace(":", "_")
            if key not in fitted or score > fitted[key][2]: fitted[key] = (m, predict, score)
    models, parity = {}, []
    for name, (m, predict, score) in fitted.items():
        right, ctx, keep = ranked(S["calibration"], predict(S["calibration"].x), names)
        tr, tctx, tkeep = ranked(S["threshold"], predict(S["threshold"].x), names)
        options = {}
        for what, y, ty in [("right", right[keep], tr[tkeep]), ("absent", ~S["calibration"].valid[keep], ~S["threshold"].valid[tkeep])]:
            plain = make_pipeline(StandardScaler(), LogisticRegression(max_iter=3000)).fit(ctx, y)
            # Early choice between a line and a small forest is made on held-back calibration ledgers.
            cut = int(len(y) * 0.7)
            half = make_pipeline(StandardScaler(), LogisticRegression(max_iter=3000)).fit(ctx[:cut], y[:cut])
            kw = dict(common, objective="binary:logistic", max_depth=3, n_estimators=160, learning_rate=0.05, subsample=0.8, min_child_weight=10)
            small = xgb.XGBClassifier(**kw).fit(ctx[:cut], y[:cut])
            brier = lambda p: float(np.mean((p - y[cut:]) ** 2))
            b = {"linear": brier(half.predict_proba(ctx[cut:])[:, 1]), "boosted": brier(small.predict_proba(ctx[cut:])[:, 1])}
            use = min(b, key=b.get)
            final = plain if use == "linear" else xgb.XGBClassifier(**kw).fit(ctx, y)
            options[what] = {"predictor": linear(final) if use == "linear" else trees(final), "brier": b, "p": final.predict_proba(tctx)[:, 1], "y": ty}
        table = [everywhere(options["right"]["p"], options["right"]["y"], S["threshold"].size[tkeep], S["threshold"].size, target) for target in (0.99, 0.98, 0.95)]
        models[name] = {"ranker": linear(m) if name == "logistic" else trees(m), "right": options["right"]["predictor"], "absent": options["absent"]["predictor"], "threshold": table[0]["threshold"], "limits": table, "calibrationBrier": {k: v["brier"] for k, v in options.items()}, "selectionTop1": score}
        probe = S["selection"].x[:200]
        parity.append({"model": name, "x": probe.tolist(), "ranker": np.asarray(predict(probe)).tolist(), "context": tctx[:100].tolist(), "right": options["right"]["p"][:100].tolist(), "absent": options["absent"]["p"][:100].tolist()})
        print(name, round(score, 4), json.dumps(table[0]), flush=True)
    selected = max(models, key=lambda k: models[k]["selectionTop1"])
    git = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    body = {"version": "2.0.0", "features": names, "selected": selected, "models": models}
    bundle = dict(body, modelId="lm2-" + sha(json.dumps(body, sort_keys=True).encode())[:16], metadata={"createdAt": datetime.now(timezone.utc).isoformat(), "seed": SEED, "gitCommit": git, "python": platform.python_version(), "numpy": np.__version__, "scikitLearn": sklearn.__version__, "xgboost": xgb.__version__, "trials": trials, "seconds": round(time.time() - began, 1), "data": manifest})
    out = Path(a.output); out.write_text(json.dumps(bundle, separators=(",", ":")) + "\n", encoding="utf-8")
    Path(str(out).replace(".json", ".parity.json")).write_text(json.dumps(parity, separators=(",", ":")) + "\n", encoding="utf-8")
    print(json.dumps({"modelId": bundle["modelId"], "selected": selected, "seconds": bundle["metadata"]["seconds"], "bytes": out.stat().st_size}))


main()
