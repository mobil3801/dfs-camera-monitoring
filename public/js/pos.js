// The POS feed's transaction types (server/pos.js), the one list the server and the pages use: the key a
// transaction is stored with, and the words the pages and the AI's prompt say it in.
export const POS_TYPES = {
  sale: 'Sale',
  refund: 'Refund',
  void: 'Void',
  no_sale: 'No sale (drawer opened without a sale)',
  drawer_open: 'Drawer opened',
  cancel: 'Cancelled transaction',
  discount: 'Discount',
  paid_out: 'Paid out (cash taken out of the drawer)',
  paid_in: 'Paid in',
  price_override: 'Price override',
  other: 'Other'
};
// A transaction's amount as the pages and the prompt write it ('' for none).
export const posAmount = n => (Number(n) ? `$${Math.abs(Number(n)).toFixed(2)}` : '');
