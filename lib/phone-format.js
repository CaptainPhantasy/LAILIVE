// (317) 555-0100 from +13175550100 or any way of typing the same ten digits; anything else as given.
export function formatPhone(value) {
  const text = String(value || '').trim(), digits = text.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : text;
}
