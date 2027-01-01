import { Transaction } from '../storage/database';
import { ticks } from '../core/protocol';

export async function publishSequence(tx: Transaction): Promise<string> {
    const n = await tx.get('counter','','public-cards');
    const value = BigInt(n?.value ?? '0') + 1n;
    tx.put('counter','','public-cards',{value:value.toString()}); return value.toString();
}
export function eligible(card: any, now = BigInt(Date.now())*10000n): boolean { return card && !card._deleted && (card._effectiveFromTicks == null || BigInt(card._effectiveFromTicks) <= now) && (card._effectiveToTicks == null || BigInt(card._effectiveToTicks) > now) && card.revokedAt === null && (card.expiresAt === null || ticks(card.expiresAt) > now); }
