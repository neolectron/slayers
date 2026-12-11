import { Layer } from 'effect';
import { BillingRepositoryLive } from './billing/billing.repo.ts';
import { BillingService } from './billing/billing.service.ts';
import { OrdersService } from './orders/orders.service.ts';

export const AppLayer = Layer.mergeAll(OrdersService.layer).pipe(
  Layer.provideMerge(BillingService.layer),
  Layer.provide(BillingRepositoryLive),
);
