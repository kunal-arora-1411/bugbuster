"""The failing app code that every SDK watches: the same errors, in the same order, every run."""

from __future__ import annotations

KINDS = {
    "steady": 10,
    "storm": 1,
    "incident": 10,
    "many-kinds": 5000,
    "all-new": 50_000,
    "new-under-cap": 1000,
}
# One dominant error and a tail of others, as in the Node benchmark's incident scenario.
ZIPF = ("steady", "incident")
ROUTES = ("/checkout", "/orders", "/cart", "/payments/charge", "/inventory/reserve")

_types: dict[int, type[Exception]] = {}


def _error_type(kind: int) -> type[Exception]:
    """All errors are raised from one line, so what makes two kinds different is their type."""
    if kind not in _types:
        _types[kind] = type(f"UpstreamError{kind}", (Exception,), {"__module__": "storefront"})
    return _types[kind]


def _draw(i: int) -> float:
    """A fixed pseudo-random sequence (mulberry32), as in the Node benchmark."""
    mask = 0xFFFFFFFF
    t = (i + 0x6D2B79F5) & mask
    t = ((t ^ (t >> 15)) * (t | 1)) & mask
    t ^= (t + ((t ^ (t >> 7)) * (t | 61) & mask)) & mask
    return ((t ^ (t >> 14)) & mask) / 4294967296


def kind_of(scenario: str, i: int) -> int:
    kinds = KINDS[scenario]
    if scenario not in ZIPF:
        return i % kinds
    weights = [1 / (k + 1) for k in range(kinds)]  # one dominant error and a tail of others
    point, total = _draw(i) * sum(weights), 0.0
    for kind, weight in enumerate(weights):
        total += weight
        if point < total:
            return kind
    return kinds - 1


# Eight calls deep, with the sort of local variables a web app has: an SDK that reads stack
# frames or local variables should have a realistic number of them to read.
def handle_request(i: int, kind: int) -> None:
    headers = {"host": "shop.example.com", "user-agent": "Mozilla/5.0", "accept": "*/*"}
    request = {"id": f"req_{i}", "route": ROUTES[kind % len(ROUTES)], "headers": headers}
    _checkout(request, i, kind)


def _checkout(request: dict[str, object], i: int, kind: int) -> None:
    user = {"id": i % 997, "plan": "pro", "country": "IN"}
    _place_order(request, user, i, kind)


def _place_order(request: dict[str, object], user: dict[str, object], i: int, kind: int) -> None:
    lines = [{"sku": f"sku_{n}", "quantity": n + 1, "price": 9.99 * n} for n in range(5)]
    _charge(request, user, lines, i, kind)


def _charge(request, user, lines, i: int, kind: int) -> None:
    total = sum(line["quantity"] * line["price"] for line in lines)
    _call_gateway(request, total, i, kind)


def _call_gateway(request, total: float, i: int, kind: int) -> None:
    attempt, timeout = 1, 30.0
    _send(request, total, attempt, timeout, i, kind)


def _send(request, total: float, attempt: int, timeout: float, i: int, kind: int) -> None:
    body = {"order": f"o_{100000 + i}", "total": total, "attempt": attempt}
    _read_response(body, timeout, i, kind)


def _read_response(body: dict[str, object], timeout: float, i: int, kind: int) -> None:
    raise _error_type(kind)(f"Upstream timed out after {timeout:.0f} s (order o_{100000 + i})")
