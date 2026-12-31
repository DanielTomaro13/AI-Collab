/** How many suggestions wait for a yes or no. */
export function WaitingCount({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span className="ai-waiting">
      <span aria-hidden="true">{count}</span>
      <span className="sr-only">
        {count === 1 ? '1 thing to remember waits for you' : `${count} things to remember wait for you`}
      </span>
    </span>
  );
}
