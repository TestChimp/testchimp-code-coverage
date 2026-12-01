import { test } from 'node:test';
import { assertBodyChanged, assertIdChanged, assertSame, assertSigs } from './helpers.mjs';

test('python: fastapi/django views, classes, properties, nested defs, overload stubs, TYPE_CHECKING', async () => {
  const src = `"""Orders API."""
from typing import overload, TYPE_CHECKING
import os

router = APIRouter()
LIMIT = int(os.environ.get("LIMIT", "10"))

@router.get("/orders/{order_id}")
async def get_order(order_id: int, /, expand: bool = False, *args, db=Depends(get_db), **kwargs) -> Order:
    def load():
        return db.get(order_id)
    return load()

class OrderView(View):
    """View."""
    template_name = "orders.html"

    def __init__(self, svc):
        self.svc = svc

    @property
    def total(self):
        return self.svc.total()

    @total.setter
    def total(self, v):
        self.svc.set_total(v)

    @overload
    def find(self, key: int) -> Order: ...
    @overload
    def find(self, key: str) -> Order: ...
    def find(self, key):
        return self.svc.find(key)

    class Meta:
        ordering = ["-created"]

if TYPE_CHECKING:
    def helper(x: int) -> int: ...
else:
    def helper(x):
        return x

if __name__ == "__main__":
    run()
`;
  await assertSigs('services/api/app/orders/views.py', src, [
    'module <module>',
    'function get_order(order_id, /, expand, *args, db, **kwargs)',
    'class-init OrderView.<class-init>',
    'constructor OrderView.__init__(self, svc)',
    'method OrderView.total(self)',
    'method OrderView.total.setter(self, v)',
    'method OrderView.find(self, key)',
    'class-init OrderView.Meta.<class-init>',
    'function helper(x)',
    'function helper(x)#2',
  ]);
});

const BASE = `def refund(order_id, cents=0):
    order = repo.get(order_id)
    if order is None:
        raise NotFound('order')
    return Refund(order_id, cents)
`;

test('python stability: quotes, comments, trailing commas, type hints', async () => {
  const fmt = `def refund(order_id, cents=0):  # entry point
    # fetch
    order = repo.get(order_id,)
    if order is None:
        raise NotFound("order")
    return Refund(
        order_id,
        cents,
    )
`;
  await assertSame('svc/refunds.py', BASE, fmt, 'refund(order_id, cents)');
  // adding type hints changes the body, not the identity
  await assertBodyChanged('svc/refunds.py', BASE, BASE.replace('def refund(order_id, cents=0)', 'def refund(order_id: str, cents: int = 0)'), 'refund(order_id, cents)');
});

test('python identity: added parameter or rename', async () => {
  await assertIdChanged('svc/refunds.py', BASE, 'refund(order_id, cents)', BASE.replace('cents=0)', 'cents=0, reason=None)'), 'refund(order_id, cents, reason)');
  await assertBodyChanged('svc/refunds.py', BASE, BASE.replace("'order'", "'missing'"), 'refund(order_id, cents)');
});
