import { createRoot } from 'react-dom/client';
import { useState } from 'react';

async function fetchTotal(quantity: number): Promise<number> {
  const res = await fetch(`/api/price?quantity=${quantity}`);
  return (await res.json()).total;
}

// Never rendered by the tests: shows up as not reached.
function AdminPanel() {
  return <button onClick={() => exportReport()}>Export</button>;
}

function exportReport() {
  return 'report';
}

function App() {
  const [quantity, setQuantity] = useState(0);
  const [total, setTotal] = useState(0);

  async function addItem() {
    const next = quantity + 1;
    setQuantity(next);
    setTotal(await fetchTotal(next));
  }

  return (
    <main>
      <button onClick={addItem}>Add item</button>
      <p data-testid="total">Total: {total}</p>
      {new URLSearchParams(location.search).has('admin') ? <AdminPanel /> : null}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
