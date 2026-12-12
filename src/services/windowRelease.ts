/** Closing is reversible until the native main thread accepts this exact ticket. Don't race a
 * save, and recheck edits/confirmations which might have started while the save was landing. */
export function windowRelease(held: () => boolean, settle: () => Promise<void>, release: (ticket: number) => Promise<boolean>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: number | null = null;
  const check = async (ticket: number) => {
    if (ticket !== current) return;
    if (!held()) {
      await settle();
      if (ticket !== current) return;
      if (!held() && await release(ticket).catch(() => false)) return;
    }
    if (ticket === current) timer = setTimeout(() => void check(ticket), 30_000);
  };
  const cancel = () => {
    current = null;
    clearTimeout(timer);
  };
  return {
    close(ticket: number) {
      cancel();
      current = ticket;
      timer = setTimeout(() => void check(ticket), 5_000);
    },
    cancel,
  };
}
