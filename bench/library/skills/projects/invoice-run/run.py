import csv, os, sys
from decimal import Decimal
from layout import page   # draws one invoice

RATE = Decimal(os.environ["RATE"])
OUT = os.environ.get("OUT", "out")

def rows(path):
    with open(path, newline="", encoding="cp1252") as f:
        yield from csv.DictReader(f, delimiter=";")

def main(path):
    number = int(open("last.txt").read())
    groups = {}
    for r in rows(path):
        if r["billable"] != "x":
            continue
        groups.setdefault(r["client"], []).append(r)
    for client, items in sorted(groups.items()):
        number += 1
        hours = sum(Decimal(i["hours"].replace(",", ".")) for i in items)
        page(f"{OUT}/{number}-{client}.pdf", number, client, items, hours * RATE)
        print(number, client, hours, hours * RATE)
    open("last.txt", "w").write(str(number))

main(sys.argv[1])
