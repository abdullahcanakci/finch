/** Runs at most `size` pieces of work at a time; the others wait their turn, in order. */
export type Limiter = <T>(work: () => Promise<T>) => Promise<T>;

/** How many requests a Worker can have open at once. */
export const CONNECTIONS = 6;

export function limiter(size: number): Limiter {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (work) => {
    if (running >= size) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
    try {
      return await work();
    } finally {
      // The place passes straight to the next in line, so nobody else can take it in between.
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
