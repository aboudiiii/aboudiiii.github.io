-- Add CINEMOTION Pro (PowerPoint template, single ZIP download) to the shop catalog.
-- Before applying: upload the file to private R2 at products/CINEMOTION_Pro_Early_Access.zip
-- (and the cover at covers/cinemotion_cover.jpg). Price: 499 cents = $4.99 early access.
INSERT INTO shop_products
(product_key,title_ar,title_en,description_ar,description_en,price_usd_cents,file_a4_key,file_letter_key,file_single_key,cover_key,is_single,section,sort_order,content_type,updated_at)
VALUES
('g','CINEMOTION Pro – قالب PowerPoint سينمائي (نسخة مبكرة)','CINEMOTION Pro – Cinematic PowerPoint Template (Early Access)','قالب عروض PowerPoint بطابع سينمائي، بنسختين داكنة وفاتحة وست تصاميم جاهزة. ملف PowerPoint قابل للتعديل (وليس PDF).','A cinematic PowerPoint template in dark and light versions with six ready layouts. Editable PowerPoint file (not a PDF).',499,NULL,NULL,'products/CINEMOTION_Pro_Early_Access.zip','covers/cinemotion_cover.jpg',1,'planners',5,'download',unixepoch()*1000);
