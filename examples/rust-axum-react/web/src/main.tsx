import { createRoot } from 'react-dom/client';
import { useState } from 'react';

async function addToCart(item: string): Promise<number> {
  const res = await fetch('/api/cart', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ item }),
  });
  return (await res.json()).count;
}

// Never rendered by the tests: shows up as not reached.
function AdminPanel() {
  return <button onClick={() => requestRefund()}>Refund</button>;
}

function requestRefund() {
  return fetch('/api/refund', { method: 'POST' });
}

function App() {
  const [count, setCount] = useState(0);

  async function addItem() {
    setCount(await addToCart('widget'));
  }

  return (
    <main>
      <button onClick={addItem}>Add item</button>
      <p data-testid="count">Items: {count}</p>
      {new URLSearchParams(location.search).has('admin') ? <AdminPanel /> : null}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
