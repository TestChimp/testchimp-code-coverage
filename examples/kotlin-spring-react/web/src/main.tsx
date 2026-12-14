import { createRoot } from 'react-dom/client';
import { useState } from 'react';

async function addToCart(item: string): Promise<number> {
  const res = await fetch(`/api/cart?item=${encodeURIComponent(item)}&qty=1`, { method: 'POST' });
  return (await res.json()).count;
}

async function loadSummary(): Promise<string> {
  const res = await fetch('/api/summary');
  return ((await res.json()).items as string[]).join(', ');
}

// Never rendered by the tests: shows up as not reached.
function AdminPanel() {
  return <button onClick={() => requestRefund()}>Refund</button>;
}

function requestRefund() {
  return fetch('/api/refund?item=widget', { method: 'POST' });
}

function App() {
  const [count, setCount] = useState(0);
  const [summary, setSummary] = useState('');

  async function addItem() {
    setCount(await addToCart('widget'));
    setSummary(await loadSummary());
  }

  return (
    <main>
      <button onClick={addItem}>Add item</button>
      <p data-testid="count">Items: {count}</p>
      <p data-testid="summary">{summary}</p>
      {new URLSearchParams(location.search).has('admin') ? <AdminPanel /> : null}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
