-- Add the QR-menu method guide (PDF guide + ready files, single ZIP download) to the shop catalog.
-- Before applying: upload the file to private R2 at products/QR_Menu_Guide_Bundle.zip
-- (and the cover at covers/qrmenu_cover.jpg). Price: 666 cents = $6.66 (about 10,000 IQD at 1,500).
INSERT INTO shop_products
(product_key,title_ar,title_en,description_ar,description_en,price_usd_cents,file_a4_key,file_letter_key,file_single_key,cover_key,is_single,section,sort_order,content_type,updated_at)
VALUES
('q','سوّي منيو QR للمطاعم: الطريقة والملفات','Make QR Menus for Restaurants: Method and Files','دليل عملي بالعراقي (١٣ صفحة) لشغل جانبي: تسوي منيو QR للمطاعم والكافيهات وتبيعه. ووياه ملفات جاهزة: قالب المنيو، مولّد ستاند الطاولة، كلام العرض، جدول الأسعار، ومنشورات إنستغرام. ملف مضغوط واحد (ZIP).','A practical guide in Iraqi Arabic (13 pages) for a side job: making QR menus for restaurants and cafes, with ready files: menu template, table-stand generator, pitch script, price list and Instagram posts. One ZIP file.',666,NULL,NULL,'products/QR_Menu_Guide_Bundle.zip','covers/qrmenu_cover.jpg',1,'planners',6,'download',unixepoch()*1000);
