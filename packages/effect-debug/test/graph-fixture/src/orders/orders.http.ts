import { Effect } from 'effect';
import { checkout } from './orders.usecases.ts';

export const handleCheckout = (orderId: string) =>
  checkout(orderId).pipe(Effect.withSpan('http.checkout'));
