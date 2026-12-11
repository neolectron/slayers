import { Context, Effect, Layer } from 'effect';
import { BillingService } from '../billing/billing.service.ts';

export class OrdersService extends Context.Service<OrdersService>()('fixture/OrdersService', {
  make: Effect.gen(function* () {
    const billing = yield* BillingService;
    return {
      place: Effect.fn('Orders.place')(function* (orderId: string) {
        const amount = yield* billing.charge(orderId);
        return { orderId, amount };
      }),
      // No span name: the method is named after its service.
      count: (status: string) => Effect.succeed(status.length),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
