-- Competitive catalog pricing. Only current product catalog rows are updated.
-- Historical shop_orders and shop_order_items remain untouched; new checkouts read these prices.
UPDATE shop_products SET price_usd_cents = CASE product_key
  WHEN 'i' THEN 599 WHEN 'k' THEN 349
  WHEN 'm' THEN 249 WHEN 'a' THEN 249 WHEN 'f' THEN 249 WHEN 's' THEN 349
  WHEN 'p' THEN 349 WHEN 'c' THEN 349 WHEN 'e' THEN 349 WHEN 't' THEN 249
  WHEN 'n' THEN 249 WHEN 'r' THEN 249
  WHEN 'y' THEN 399 WHEN 'j' THEN 399 WHEN 'v' THEN 399 WHEN 'x' THEN 399
  ELSE price_usd_cents END,
  updated_at = unixepoch()*1000
WHERE product_key IN ('i','k','m','a','f','s','p','c','e','t','n','r','y','j','v','x');

UPDATE shop_products SET description_ar = 'رواية خيالية من ١٦ فصلاً. تُقرأ مباشرة داخل قارئ تيليجرام المحمي بعد تأكيد الشراء، ولا يُسلّم ملف الرواية.', description_en = 'A 16-chapter fantasy novel. Read directly in the protected Telegram reader after purchase; no novel file is delivered.', updated_at = unixepoch()*1000 WHERE product_key = 'n';
UPDATE shop_products SET description_ar = 'رواية نفسية غامضة من ١٦ فصلاً. تُقرأ مباشرة داخل قارئ تيليجرام المحمي بعد تأكيد الشراء، ولا يُسلّم ملف الرواية.', description_en = 'A 16-chapter psychological mystery. Read directly in the protected Telegram reader after purchase; no novel file is delivered.', updated_at = unixepoch()*1000 WHERE product_key = 'r';


-- The programming books use the same protected Telegram reader delivery flow.
UPDATE shop_products SET description_ar = 'كتاب تعليمي من ٥٣ صفحة. يُقرأ مباشرة داخل قارئ تيليجرام المحمي بعد تأكيد الشراء، ولا يُسلّم ملف PDF.', description_en = 'A 53-page educational book. Read directly in the protected Telegram reader after purchase; no PDF file is delivered.', updated_at = unixepoch()*1000 WHERE product_key = 'y';
UPDATE shop_products SET description_ar = 'كتاب تعليمي من ٦٢ صفحة. يُقرأ مباشرة داخل قارئ تيليجرام المحمي بعد تأكيد الشراء، ولا يُسلّم ملف PDF.', description_en = 'A 62-page educational book. Read directly in the protected Telegram reader after purchase; no PDF file is delivered.', updated_at = unixepoch()*1000 WHERE product_key = 'j';
UPDATE shop_products SET description_ar = 'كتاب تعليمي من ٤٧ صفحة. يُقرأ مباشرة داخل قارئ تيليجرام المحمي بعد تأكيد الشراء، ولا يُسلّم ملف PDF.', description_en = 'A 47-page educational book. Read directly in the protected Telegram reader after purchase; no PDF file is delivered.', updated_at = unixepoch()*1000 WHERE product_key = 'v';
UPDATE shop_products SET description_ar = 'كتاب تعليمي من ٩٣ صفحة. يُقرأ مباشرة داخل قارئ تيليجرام المحمي بعد تأكيد الشراء، ولا يُسلّم ملف PDF.', description_en = 'A 93-page educational book. Read directly in the protected Telegram reader after purchase; no PDF file is delivered.', updated_at = unixepoch()*1000 WHERE product_key = 'x';
