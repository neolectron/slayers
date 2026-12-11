import { Effect } from 'effect';
import { BillingService } from '../billing/billing.service.ts';
import { OrdersService } from './orders.service.ts';

export const checkout = Effect.fn('Checkout.run')(function* (orderId: string) {
  const orders = yield* OrdersService;
  const billing = yield* BillingService;
  const order = yield* orders.place(orderId);
  if (order.amount === 0) yield* billing.refund(orderId);
  return order;
});

const cancel = Effect.fn('Checkout.cancel')(function* (orderId: string) {
  const billing = yield* BillingService;
  yield* billing.refund(orderId);
});

// Not exported: a program, not a use case.
const audit = Effect.fn('Checkout.audit')(function* () {
  yield* Effect.log('audit');
});

export { cancel };
export const run = Effect.fn('Checkout.runAudit')(function* () {
  yield* audit();
});
