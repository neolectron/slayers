import { Context, Effect, Layer } from 'effect';
import { BillingRepository } from './billing.repo.ts';

export class BillingService extends Context.Service<BillingService>()('fixture/BillingService', {
  make: Effect.gen(function* () {
    const repository = yield* BillingRepository;

    // A local helper: its calls are attributed to the methods that use it.
    const loadInvoice = Effect.fn(function* (id: string) {
      return yield* repository.findInvoice(id);
    });

    const refund = Effect.fn('Billing.refund')(function* (id: string) {
      const invoice = yield* loadInvoice(id);
      yield* repository.saveInvoice({ ...invoice, amount: 0 });
    });

    return {
      charge: Effect.fn('Billing.charge')(function* (id: string) {
        const invoice = yield* loadInvoice(id);
        return invoice.amount;
      }),
      refund,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
