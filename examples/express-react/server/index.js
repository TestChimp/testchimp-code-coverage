const express = require('express');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'web', 'dist')));
app.get('/', (_req, res) => {
  res.type('html').send('<!doctype html><div id="root"></div><script src="/app.js"></script>');
});

function priceFor(quantity) {
  return quantity * 12.5;
}

function applyCoupon(total, code) {
  if (code === 'HALF') {
    return total / 2;
  }
  return total;
}

app.get('/api/price', (req, res) => {
  const quantity = Number(req.query.quantity || 0);
  res.json({ total: priceFor(quantity) });
});

// Nothing in the tests calls this, so it should show up as not executed.
app.get('/api/coupon', (req, res) => {
  res.json({ total: applyCoupon(Number(req.query.total || 0), String(req.query.code || '')) });
});

const port = Number(process.env.PORT || 4310);
app.listen(port, '127.0.0.1', () => console.log(`listening on ${port}`));
