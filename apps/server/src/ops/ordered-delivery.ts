/** A place in a scope's delivery order, held from the revision lock until commit or rollback. */
export interface DeliverySlot {
  settled: boolean;
  deliver: (() => void) | null;
}

/**
 * Sends each scope's committed operations in revision order.
 *
 * Transactions on one chart or dataset commit in revision order (the row lock serializes them),
 * but the code after each commit can run in any order. So each transaction reserves a slot while
 * it holds the row lock, which makes slot order equal revision order on this instance, and
 * settles it after commit (with what to send) or after rollback (with nothing). A slot's
 * messages go out only once every earlier slot of the scope is settled.
 */
export class OrderedDelivery {
  private readonly queues = new Map<string, DeliverySlot[]>();

  /** Call while holding the scope's revision row lock. */
  reserve(scopeKey: string): DeliverySlot {
    const slot: DeliverySlot = { settled: false, deliver: null };
    const queue = this.queues.get(scopeKey);
    if (queue === undefined) this.queues.set(scopeKey, [slot]);
    else queue.push(slot);
    return slot;
  }

  /** Call exactly once per slot: with `deliver` after commit, or with null after rollback. */
  settle(scopeKey: string, slot: DeliverySlot, deliver: (() => void) | null): void {
    slot.settled = true;
    slot.deliver = deliver;
    const queue = this.queues.get(scopeKey);
    if (queue === undefined) return;
    while (queue[0]?.settled === true) {
      queue.shift()?.deliver?.();
    }
    if (queue.length === 0) this.queues.delete(scopeKey);
  }
}
