"""Offline scoring only. Inputs are the filed responses and question indices."""
import io
import json
import re
import sys
from contextlib import redirect_stdout
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path

source = Path(__file__).resolve().parents[3] / "artifacts/annual-table-trial/sources"


def number(value):
    value = str(value).replace("$", "").replace(",", "").strip().rstrip("%")
    if value.startswith("(") and value.endswith(")"):
        value = "-" + value[1:-1]
    return Decimal(value)


def recompute(index, report):
    """Independent check of numerical labels from raw rows and paragraphs only."""
    rows = report["table"]["table"]
    paragraphs = {p["order"]: p["text"] for p in report["paragraphs"]}

    def cell(row, column):
        return number(rows[row-1][column])

    def amount(para, regex):
        return number(re.search(regex, paragraphs[para]).group(1))

    def negative_year():
        return number(next(rows[1][c] for c in (1, 2) if cell(7, c) < 0))

    def leasehold_year():
        row = next(r for r in (3, 6) if cell(r, 1) < 50)
        return number(rows[row-2][0][-4:])

    def lowest_eps():
        return number(rows[1][min((1, 2, 3), key=lambda c: cell(5, c))])

    def growth(row, old):
        return (cell(row, 1) / cell(row, old) - 1) * 100

    operations = {
        127: lambda: cell(7, 1) + 1000 * amount(4, r"\$([.\d]+) million unrecognized"),
        23: lambda: sum(amount(p, r"granted ([\d,]+) PSUs") for p in (5, 6)),
        91: lambda: 100 * cell(5, 1) / cell(7, 1),
        24: lambda: cell(3, 1) / amount(2, r"([\d,]+) employees"),
        126: lambda: sum(cell(3, c) for c in (1, 2, 3)) / 3,
        89: lambda: cell(5, 1) - cell(5, 2),
        232: leasehold_year,
        272: lowest_eps,
        159: negative_year,
        264: lambda: cell(4, 1) - cell(4, 2),
        248: lambda: (cell(6, 1) + cell(6, 2)) / 2,
        32: lambda: growth(7, 2),
        164: lambda: sum(cell(3, c) for c in (1, 2, 3)) / 3,
        18: lambda: growth(6, 3),
        241: lambda: cell(3, 1) / cell(6, 1),
        236: lambda: amount(7, r"Payments of S\$(\d+) million") +
                     amount(7, r"and S\$(\d+) million for the acquisition"),
        133: lambda: amount(3, r"Americas region contributed (\d+)%") -
                     amount(3, r"EMEA region contributed (\d+)%"),
        120: lambda: growth(6, 2),
    }
    return operations[index]().quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def main():
    # The parent checks source hashes before this process starts.
    sys.path.insert(0, str(source))
    from tatqa_eval import evaluate_json
    from tatqa_metric import TaTQAEmAndF1
    import numpy
    import pandas
    import scipy

    dataset = json.loads((source / "tatqa_dataset_dev.json").read_text(encoding="utf8"))
    gold, predictions, computed = [], {}, []
    metric = TaTQAEmAndF1()
    for item in json.load(sys.stdin):
        report = dataset[item["context"]]
        qa = report["questions"][item["question"]]
        uid = qa["uid"]
        assert uid == item["uid"]
        gold.append({"questions": [qa]})
        prediction = item.get("prediction")
        if prediction is not None:
            predictions[uid] = prediction
        metric(qa, *(prediction or [None, None]))
        calculated = recompute(item["context"], report)
        label = qa["answer"]
        assert calculated == number(label[0] if isinstance(label, list) else label), uid
        computed.append(float(calculated))
    official = io.StringIO()
    with redirect_stdout(official):
        evaluate_json(gold, predictions)
    em, f1, scale, _ = metric.get_overall_metric()
    for k, v in [("Exact-match accuracy", em), ("F1 score", f1), ("Scale score", scale)]:
        assert f"{k} {100*v:.2f}" in official.getvalue()
    print(json.dumps({
        "EM": em, "F1": f1, "scale": scale,
        "perItem": [{"uid": q["uid"], "EM": q["em"], "F1": q["f1"], "computed": computed[i]}
                    for i, q in enumerate(metric.get_raw())],
        "cli": official.getvalue(),
        "versions": {"python": sys.version.split()[0], "numpy": numpy.__version__,
                     "pandas": pandas.__version__, "scipy": scipy.__version__},
    }, allow_nan=False))


if __name__ == "__main__":
    main()
