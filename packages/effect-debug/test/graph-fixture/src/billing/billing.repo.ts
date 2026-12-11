import { Context, Effect, Layer } from 'effect';

export interface Invoice {
  readonly id: string;
  readonly amount: number;
}

// A shape declared as a type, implemented by `Layer.effect`.
export class BillingRepository extends Context.Service<
  BillingRepository,
  {
    readonly findInvoice: (id: string) => Effect.Effect<Invoice>;
    readonly saveInvoice: (invoice: Invoice) => Effect.Effect<void>;
  }
>()('fixture/BillingRepository') {}

export const BillingRepositoryLive = Layer.effect(
  BillingRepository,
  Effect.sync(() => {
    const invoices = new Map<string, Invoice>();
    return {
      findInvoice: Effect.fn('BillingRepository.findInvoice')(function* (id: string) {
        return yield* Effect.sync(() => invoices.get(id) ?? { id, amount: 0 });
      }),
      saveInvoice: Effect.fn('BillingRepository.saveInvoice')(function* (invoice: Invoice) {
        yield* Effect.sync(() => invoices.set(invoice.id, invoice));
      }),
    };
  }),
);
