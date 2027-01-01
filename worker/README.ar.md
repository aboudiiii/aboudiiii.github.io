# الـ Worker: تقييمات وتعليقات وطلبات واشتراكات وحسابات

يعمل على Cloudflare Workers (مجاني) مع قاعدة D1. بدون أي مكتبات.

| المسار | الوظيفة |
|---|---|
| `POST /api/rating`, `/api/comment` | تقييم/تعليق من الموقع، يصلك على تيليجرام للموافقة |
| `GET /api/feed` | المقبول فقط |
| `POST /api/orders` | البوت يبلّغ عن طلب مدفوع (مفتاح `X-Bot-Key`) |
| `GET /api/stats` | عدد الطلبات لكل كتاب («الأكثر طلبًا») |
| `GET /api/admin/summary` | لوحة المالك: الإيرادات المسجلة والطلبات والمنتجات والأيام الأخيرة (Telegram owner only) |
| `GET/POST /api/admin/coupons` | إدارة الكوبونات والعروض وسجل تدقيق المالك (Telegram owner only) |
| Cron يومي 08:00 بتوقيت بغداد | تقرير يومي تلقائي للمالك عبر تيليجرام، مع ملخص أسبوعي يوم الاثنين وشهري في أول يوم |
| `POST /api/auth/request` ثم `/verify` | دخول الزبون برمز يصل بالبريد |
| `GET /api/me` | مشتريات الزبون (يحتاج Bearer token) |
| `POST /api/subscribe` + `/api/confirm` + `/api/unsubscribe` | الاشتراك بالبريد (تأكيد مزدوج) |
| `/tg/<secret>` | webhook بوت الإعلانات (`/start` و`/stop` و`/announce` للمالك) |
| `GET /reader`, `/reader/app.js`, `/reader/app.css` | صفحة القارئ المحمي داخل Telegram (Mini App): لا سكربت ولا CSS مضمّنان |
| `POST /api/shop/cart/session` | ينشئ رمزاً عشوائياً أحادي الاستخدام لنقل سلة الموقع إلى البوت (30 دقيقة)؛ يخزن hash فقط |
| `GET /api/shop/config` | سعر الصرف المركزي للعرض المزدوج USD/IQD؛ منفصل عن مضاعف تسعير الدولة |
| `POST /api/shop/reader/session` | يتحقق من توقيع Telegram ومن ملكية الطلب المؤكد، ثم ينشئ جلسة قراءة (15 دقيقة قابلة للتجديد ما دام الطلب مؤهلاً؛ حق القراءة لا ينتهي بانتهاء الجلسة) |
| `GET /api/shop/reader/page/<n>` | صفحة واحدة كصورة WebP بتوكن الجلسة، مع حد معدل وسقف عرض لكل جلسة |
| `POST /shop-tg/<SHOP_TG_WEBHOOK_SECRET>` | webhook بوت المتجر (مستقل تماماً عن بوت الإعلانات) |
| `GET /setup-shop/<SHOP_TG_WEBHOOK_SECRET>` | تسجيل webhook بوت المتجر مرة واحدة. لا تفتحه قبل موعد الانتقال النهائي |

## النشر الآمن: مراحل منفصلة وموافقة قبل كل عملية إنتاجية
المستودع **عام**. لا تُرفع نسخ احتياطية ولا بيانات عملاء ولا أسرار إلى GitHub أو إلى Actions Artifacts أبداً. لكل عملية إنتاجية أداة مستقلة، وكلها يدوية فقط (لا تعمل عند الدفع ولا عند فتح PR):

| المرحلة | الأداة | ما تفعله وما لا تفعله |
|---|---|---|
| 1. نسخة D1 احتياطية | **محلياً فقط:** `node scripts/d1-backup.mjs --out <مجلد خارج المستودع>` | تصدّر القاعدة، وتتحقق منها (`integrity_check` وأعداد الصفوف مقابل القاعدة الحية بـSELECT فقط)، وتسجّل علامة Time Travel ومانيفست. ترفض أي مجلد داخل مستودع Git. لا workflow ولا artifact لها |
| 2. تطبيق migration | `node scripts/d1-migrate-one.mjs ...` محلياً، أو `d1-migrate.yml` | ملف واحد في كل تشغيل، تجربة جافة افتراضياً (`--execute` للتنفيذ)، يشترط: أنه التالي في الطابور، وبصمة sha256 للملف الذي راجعته، وعبارة `APPLY <الملف>`، وعلامة Time Travel |
| 3. التحقق من R2 | `node scripts/verify-r2-assets.mjs` | قراءة فقط: يتحقق من وجود الـ534 كائناً وحجمها وصيغتها (بما فيها الـ488 صفحة). لا يكتب ولا يحذف |
| 4. الأسرار | محلياً: `npx wrangler secret put NAME`، أو `worker-secrets.yml` | الـworkflow يقبل أربعة أسرار فقط (`SHOP_OWNER_ID` و`SHOP_PAYMENT_INSTRUCTIONS` و`BREVO_API_KEY` و`MAIL_FROM`). توكنات البوتات وأسرار الـwebhook تُضبط محلياً فقط |
| 5. نشر الكود | `deploy-worker.yml` | يشغّل الاختبارات، ويرفض النشر إن بقيت migrations معلّقة، ويجري `--dry-run` ثم ينشر. لا migrations ولا أسرار ولا R2 |
| 6. webhook بوت المتجر | يدوياً: `GET /setup-shop/<SHOP_TG_WEBHOOK_SECRET>` | بعد نجاح اختبار بوت منفصل فقط. تسجيله على بوت المتجر الحقيقي يوقف الـpolling القديم على Termux |

**قبل أول تشغيل لأي workflow:** أنشئ البيئات بنفسك وفعّل Required reviewers. إشارة `environment:` إلى بيئة غير موجودة تُنشئها GitHub تلقائياً **بلا مراجعين**، فيسقط شرط الموافقة بصمت.

إعداد GitHub لمرة واحدة (Settings ← Environments): أنشئ البيئات الأربع: `production-db` و`production-worker` و`production-secrets` و`production-feedback`، وفعّل **Required reviewers** على كل منها. ثم ضع بيانات Cloudflare (`CLOUDFLARE_API_TOKEN` و`CLOUDFLARE_ACCOUNT_ID`) كأسرار لـ**البيئة** وليس للمستودع، فلا يستطيع أي تشغيل قراءتها دون موافقتك.

مثال لتطبيق migration واحدة (من مجلد `worker`):
```
node scripts/d1-backup.mjs --out "E:\backups\hayali"
node scripts/d1-migrate-one.mjs --file 0004_shopbot.sql --sha256 <البصمة> --bookmark <العلامة> --confirm "APPLY 0004_shopbot.sql"
node scripts/d1-migrate-one.mjs --file 0004_shopbot.sql --sha256 <البصمة> --bookmark <العلامة> --confirm "APPLY 0004_shopbot.sql" --execute
```
الأمر الأول يأخذ النسخة، والثاني تجربة جافة تعرض الخطة ولا تغيّر شيئاً، والثالث ينفّذ. بصمات الملفات وترتيب التنفيذ الكامل في `SHOPBOT-MIGRATION.md`.

## بوابة الإنتاج: ماذا تضمن وما لا تضمن
كل workflow يمس الإنتاج (`deploy-worker.yml` و`d1-migrate.yml` و`worker-secrets.yml` و`clear-feedback.yml`) يعمل فقط من فرع `main`، وخطوته الأولى «Verify the production gate» تفشل فوراً، قبل أي أمر آخر، إلا إذا وُجد في **بيئة** الـworkflow سر باسم `PRODUCTION_GATE` بقيمة محددة. وبذلك لا يكفي وجود اسم البيئة: إن لم تُنشأ البيئة أو أُعيد إنشاؤها تلقائياً من GitHub، فلا يوجد السر ويتوقف التشغيل قبل أن يلمس شيئاً. أسرار Cloudflare لا تُمرَّر إلا إلى الخطوات التي تحتاجها بعد هذه البوابة.

| البيئة | قيمة `PRODUCTION_GATE` | تستخدمها |
|---|---|---|
| `production-worker` | `production-worker:approvals-enabled` | `deploy-worker.yml` |
| `production-db` | `production-db:approvals-enabled` | `d1-migrate.yml` |
| `production-secrets` | `production-secrets:approvals-enabled` | `worker-secrets.yml` |
| `production-feedback` | `production-feedback:approvals-enabled` | `clear-feedback.yml` |

**ترتيب الإعداد (لكل بيئة، وبهذا الترتيب):**
1. Settings ← Environments ← New environment بالاسم أعلاه.
2. فعّل **Required reviewers** (أنت)، وفعّل **Prevent self-review** إن كان معك مراجع آخر، وفي **Deployment branches** اختر `main` فقط.
3. أضف أسرار Cloudflare كأسرار **لهذه البيئة**.
4. أضف **آخر شيء** السر `PRODUCTION_GATE` بقيمته من الجدول، **داخل البيئة وليس في المستودع** (نسخة على مستوى المستودع تُسقط الحماية).

**حدود الضمان:** السر شهادة منك على أنك أنهيت الخطوات 1 إلى 3، ولا يستطيع الـworkflow أن يتحقق من المراجعين بنفسه. الحماية الفعلية للموافقة تنفّذها GitHub على خوادمها. بعد الإعداد جرّب `d1-migrate.yml` تجربة جافة (بدون `execute`) وتأكد أن التشغيل ينتظر موافقتك قبل أن يبدأ. وفي أي وقت يمكنك تعطيل أي workflow من تبويب Actions.

## جرد الأسرار (لا تحذف أي سر قبل مراجعة هذا الجدول)
Cloudflare لا يسمح بقراءة قيمة سر بعد حفظه، فنسخة GitHub أو مدير كلمات المرور قد تكون **المرجع الوحيد**. لا تحذف أي سر من GitHub أو Cloudflare قبل حفظ قيمته في مكان آمن والتأكد من أنه لم يعد مستخدماً. أسماء فقط هنا، والقيم لا تُكتب في أي ملف أو محادثة:

| السر | أين يعيش | من يستخدمه | ملاحظة |
|---|---|---|---|
| `TG_TOKEN` | Cloudflare + GitHub | الـWorker (بوت الإعلانات والتقارير والنشر في القناة) و`telegram-post.yml` | مستخدم |
| `TG_CHANNEL` | Cloudflare + GitHub | الـWorker (النشر التلقائي) و`telegram-post.yml` | مستخدم |
| `TG_OWNER_ID` | Cloudflare (ونسخة GitHub إن وُجدت) | الـWorker: دخول المالك والتقارير اليومية | مستخدم |
| `TG_WEBHOOK_SECRET` | Cloudflare (ونسخة GitHub إن وُجدت) | الـWorker: مسار `/tg/<secret>` | مستخدم، تدويره يتطلب إعادة تسجيل الـwebhook |
| `RATE_SALT` | Cloudflare (ونسخة GitHub إن وُجدت) | الـWorker: رموز الدخول وحدود المعدل | مستخدم، تغييره يبطل الرموز المعلّقة |
| `BOT_API_KEY` | Cloudflare (ونسخة GitHub إن وُجدت) | `POST /api/orders` من البوت القديم | مستخدم، والبوت القديم يحمل نسخة منه |
| `BREVO_API_KEY`، `MAIL_FROM` | غير مضبوطين على Cloudflare حالياً | `mail.js`: الدخول بالبريد والاشتراك | الدخول بالبريد معطّل حتى يُضبطا. ويقبلهما `worker-secrets.yml` من أسرار البيئة |
| `SHOP_TG_TOKEN`، `SHOP_TG_WEBHOOK_SECRET` | Cloudflare (ونسخة GitHub إن وُجدت) | بوت المتجر والقارئ | تُضبط محلياً فقط. `SHOP_TG_TOKEN` الحالي يعود إلى البوت الحقيقي، فلا تغيّره قبل الانتقال النهائي |
| `SHOP_OWNER_ID`، `SHOP_PAYMENT_INSTRUCTIONS`، `SHOP_RECEIPTS_CHANNEL_ID` | أسرار Worker | بوت المتجر | قناة خاصة لمراجعة الإيصالات والدعم؛ اضبطها عبر `worker-secrets.yml` أو `wrangler secret put` |
| `PRODUCTION_GATE` | **أسرار البيئات فقط** (قيمة مختلفة لكل بيئة، انظر «بوابة الإنتاج») | الخطوة الأولى في كل workflow إنتاجي | لا تنشئه على مستوى المستودع. قيمته ليست سراً حساساً، لكنه شهادة بأن البيئة أُعدّت عمداً |
| `CLOUDFLARE_API_TOKEN`، `CLOUDFLARE_ACCOUNT_ID` | GitHub | `deploy-worker.yml` و`d1-migrate.yml` و`worker-secrets.yml` (يُفضّل كأسرار بيئات)، **و`clear-feedback.yml` (صار يعمل من بيئة `production-feedback`)** | مستخدمان. تُحفظ كأسرار لكل بيئة منتجة، ولا تحذف النسخة القديمة من المستودع قبل نقلها إلى البيئات الأربع |
| `STAGING_CLOUDFLARE_API_TOKEN`، `STAGING_CLOUDFLARE_ACCOUNT_ID` | GitHub (بيئة `staging` فقط) | `staging.yml` فقط (بيئة الاختبار المعزولة). لا تحذفهما؛ ولا تضع فيهما بيانات الإنتاج (انظر STAGING_SETUP_GUIDE.md) |
| `CLOUDFLARE_D1_DATABASE_ID` | GitHub (قديم) | لم يعد يستخدمه أي workflow (المعرّف في `wrangler.toml`) | آمن للإبقاء، ولا تحذفه قبل التأكد من عدم وجود أدوات أخرى تقرؤه |
| `SHOP_BOT_USERNAME` | أصبح متغيراً عاماً في `wrangler.toml` | لا سر | نسخة GitHub القديمة (إن وُجدت) غير مستخدمة |

## الإعداد اليدوي (حاسبة عادية، من جهازك)
1. `cd worker && npx wrangler login`
2. `npx wrangler d1 create hayali` ثم ضع `database_id` في `wrangler.toml`.
3. **قاعدة جديدة تماماً فقط:** `npx wrangler d1 migrations apply hayali --remote`. على قاعدة الإنتاج الحالية لا تستخدم هذا الأمر؛ طبّق الملفات واحداً واحداً بـ`scripts/d1-migrate-one.mjs` (انظر «النشر الآمن»).
4. **بوت الإعلانات:** من @BotFather أنشئ بوتًا جديدًا (غير بوت المتجر) وخذ التوكن.
5. **البريد (Brevo، مجاني):** أنشئ حسابًا، فعّل مرسلًا (Sender) وخذ مفتاح API. ضع بريد المرسل في `MAIL_FROM` داخل `wrangler.toml`. بدون نطاق خاص قد تصل الرسائل إلى «Spam».
6. الأسرار، كل واحد بأمر `npx wrangler secret put NAME`:
   `TG_TOKEN` (توكن بوت الإعلانات)، `TG_OWNER_ID` (اكتب `0` أولًا)، `TG_WEBHOOK_SECRET` (أي نص عشوائي طويل)، `RATE_SALT` (نص عشوائي)، `BOT_API_KEY` (نص عشوائي طويل، تعطيه للبوت)، `BREVO_API_KEY`.
7. `npx wrangler deploy` وانسخ العنوان `https://hayali-reviews.xxx.workers.dev` وضعه في `WORKER_URL`:
   `npx wrangler secret put WORKER_URL` (أو `[vars]` في `wrangler.toml`) ثم انشر مرة ثانية.
8. افتح `https://<عنوان-الworker>/setup/<TG_WEBHOOK_SECRET>` لتسجيل الـ webhook.
9. أرسل `/start` لبوت الإعلانات؛ سيرد بـ Chat ID. ضعه في `TG_OWNER_ID` وانشر مرة ثانية.
10. في الموقع: `assets/config.js` ضع عنوان الـ Worker في `HAYALI_API` واسم بوت الإعلانات في `HAYALI_TG_BOT`.

## لوحة الإدارة والكوبونات

- افتح `https://aboudiiii.github.io/admin.html` بعد نشر ملفات الموقع.
- الدخول حصراً عبر بوت تيليجرام، ويجب أن يطابق حساب تيليجرام قيمة السر `TG_OWNER_ID`. لا تتركها `0`؛ استخدم معرّف المالك الحقيقي.
- لوحة الإدارة تعرض الطلبات والإيرادات من جدول `orders`: ما يبلّغ عنه البوت القديم عبر `POST /api/orders`، **وطلبات بوت المتجر الجديد المؤكدة** (تُنسخ إليه تلقائياً بالرمز `shop-<رقم>`، انظر «ربط بوت المتجر بالموقع»). وتفصل الطلبات التي لا تحتوي مبلغاً مسجلاً.
- يمكن إنشاء كوبونات نسبة مئوية أو مبلغ ثابت، مع حد أدنى للسلة وفترة صلاحية وحد استخدام أقصى، وتفعيلها أو إيقافها وحذفها.
- التصدير من لوحة الإدارة: ملف CSV متوافق مع Excel، وحفظ/طباعة PDF من المتصفح.
- تشمل اللوحة عدد العملاء المعروفين من الطلبات، الأداء الشهري، وسجل إجراءات الإدارة. لا يوجد حقل حالة طلب أو سعر لكل عنصر في المخطط الحالي؛ لذلك لا تعرض اللوحة حالات دفع مفترضة أو إيراداً لكل منتج.
- التقارير الدورية تُرسل إلى حساب المالك عبر بوت تيليجرام الموجود (`TG_TOKEN` و`TG_OWNER_ID`). يعمل الجدول اليومي الساعة 08:00 بتوقيت بغداد، ويضم ملخصاً أسبوعياً يوم الاثنين وشهرياً في أول يوم.
- **كوبونات المتجر:** كوبونات هذه اللوحة (جدول `coupons`) منفصلة عن كوبونات بوت المتجر (جدول `shop_coupons`، تُنشأ بأمر `/coupon CODE PERCENT MAX` من المالك داخل البوت). بوت المتجر يحسب الخصم والمبلغ النهائي على الخادم ولا يثق بأي قيمة يرسلها العميل.
- تُطبَّق ترحيلات قاعدة البيانات واحدة واحدة فقط بـ`scripts/d1-migrate-one.mjs` أو `d1-migrate.yml` بعد نسخة احتياطية **محلية** وموافقة صريحة (انظر «النشر الآمن»). لا يوجد تطبيق تلقائي ضمن النشر.

## الإعلان عن كتاب جديد
أرسل للبوت: `/announce نص الإعلان`. يعرض لك معاينة وعدد المشتركين، اضغط «إرسال». الإرسال على دفعات (حد Cloudflare المجاني)؛ إن بقي أحد اضغط الزر مرة ثانية للمتابعة.

## ربط البوت القديم (Termux) بالموقع (الجزء الذي عليك إضافته)
أضف هذه الدالة في بوت المتجر واستدعِها عند تأكيد الدفع. المفاتيح: y,j,v,x,r,n,i,k,m,a,f,s,p,c,e,t. وضع `email` إن كان عندك.

```python
import httpx

async def report_paid_order(code, items, total_usd, email=None, telegram_id=None):
    try:
        async with httpx.AsyncClient(timeout=10) as c:
            await c.post(
                "https://<عنوان-الworker>/api/orders",
                headers={"X-Bot-Key": BOT_API_KEY},
                json={"code": code, "items": items, "total_usd": total_usd,
                      "email": email, "telegram_id": telegram_id},
            )
    except Exception:
        pass  # لا توقف التسليم بسبب الإحصائيات
```
الطلب متكرر الأمان (نفس `code` مرتين لا يُحسب مرتين). الزبون يرى مشترياته فقط إذا طابق بريده بريد الطلب.

## بوت المتجر (ShopBot) والقارئ المحمي
يعمل على الـWorker نفسه لكنه مستقل عن بوت الإعلانات: توكن مختلف (`SHOP_TG_TOKEN`) وسر webhook مختلف ومسار مختلف. الجداول `shop_*` فقط (15 جدولاً بعد الترحيلات `0004` إلى `0011`)، ولا يغيّر الجداول القديمة.

| الإعداد | النوع | أين يوضع |
|---|---|---|
| `SHOP_TG_TOKEN` | سر | محلياً `wrangler secret put` فقط |
| `SHOP_TG_WEBHOOK_SECRET` | سر (16 حرفاً فأكثر من `A-Za-z0-9_-`، وإلا يرفض الـWorker الطلب بـ503) | محلياً فقط |
| `SHOP_OWNER_ID` | سر (معرّف Telegram الرقمي للمالك، ويجب أن يكون قد أرسل `/start` للبوت) | محلياً أو `worker-secrets.yml` |
| `SHOP_PAYMENT_INSTRUCTIONS` | سر (قد يحوي بيانات حساب) | محلياً أو `worker-secrets.yml`؛ لا تُضمّن بيانات الدفع في الكود |
| `SHOP_RECEIPTS_CHANNEL_ID` | سر/معرّف قناة خاصة (مثل `-100…`) | محلياً أو `worker-secrets.yml`؛ أضف البوت مشرفاً مع صلاحية نشر/حذف الرسائل وإدارة الرسائل حسب الحاجة |
| `SHOP_READER_URL` | عام، في `[vars]` داخل `wrangler.toml` (أصل https للـWorker بلا مسار ولا `/` أخيرة) | `wrangler.toml` |
| `SHOP_BOT_USERNAME` | عام، في `[vars]` داخل `wrangler.toml` | `wrangler.toml` |
| `SHOP_FILES` | ربط R2 خاص بالـbucket `hayali-shop-files` (لا نطاق عام ولا `r2.dev`) | `wrangler.toml` |

**أوامر المالك داخل بوت المتجر:** `/help` و`/pending` (الطلبات المعلّقة) و`/stats` و`/coupon CODE PERCENT MAX` و`/receipt ID` (يعيد إرسال إيصال طلب قيد المراجعة مع زرّي القبول والرفض).

**دورة الطلب:** السلة ← إنشاء الطلب (`pending`، الخصم والمبلغ يُحسبان على الخادم، والكوبون يُحجز ذرياً) ← صورة الإيصال تُرسل حصراً إلى قناة الإيصالات الخاصة (`review`) ← موافقة المالك من أزرار القناة (التسليم ثم `approved`) أو رفضه (يُرجَع الكوبون مرة واحدة). لا تُرسل نسخة إيصال خاصة إلى محادثة المالك. رسائل الدعم وردود المالك النصية والوسائط تمر عبر القناة نفسها باستخدام الرد على رسالة العميل. الطلب المعلّق بلا إيصال يُلغى بعد 48 ساعة ويُرجَع كوبونه (الـcron اليومي 05:00 UTC).

**الحماية:** webhook يغلق عند غياب السر أو ضعفه ويقارن المسار والرأس بزمن ثابت، وحد 30 تحديثاً في الدقيقة لكل مستخدم (المالك مستثنى)، والمستخدم `blocked` يُتجاهل، وتجاهل التحديثات المكررة، وفشل إشعار المالك لا يضيّع الإيصال.

**القارئ المحمي (كتب القراءة: `n` و`r` و`y` و`j` و`v` و`x`):** بعد الموافقة يصل العميل زر «اقرأ الكتاب» (Mini App) بدل ملف PDF. الصفحات صور WebP في R2 الخاص (`reader-pages/<منتج>/<رقم>.webp`)، والتحقق: توقيع `initData` من Telegram (5 دقائق)، وطلب العميل نفسه بحالة `approved`، وجلسة 15 دقيقة تُخزَّن بصمتها فقط، وحد 10 جلسات كل 10 دقائق و60 صفحة في الدقيقة وسقف 3 أضعاف عدد الصفحات لكل جلسة. الصفحة الفارغة (0 بايت) أو المفقودة لا تُعرض ولا يُرسل رابط لكتاب صفحته الأولى أو الأخيرة ناقصة. العلامة المائية طبقة CSS من بيانات Telegram الموقّعة، وليست مدمجة في الصورة.

## ربط بوت المتجر بالموقع
البوت الجديد يكتب في `shop_orders`، بينما صفحة حساب الزبون (`/api/me`) و`/api/stats` ولوحة الإدارة والتقارير اليومية تقرأ من `orders` و`order_items`. لذلك عند **تثبيت حالة `approved`** يُنسخ الطلب (`src/shoplink.js`) إلى الجدولين القديمين بـ`INSERT OR IGNORE`:
- الرمز `shop-<رقم>`، والمبلغ هو ما دفعه العميل فعلاً (بعد الكوبون ومعامل الدولة) بالدولار، وتاريخ الدفع هو تاريخ الموافقة.
- لا تكرار: المفتاح الأساسي `code`. وأي رمز قديم مطابق لا يُستبدل.
- طلبات `pending` و`review` و`rejected` و`cancelled` و`delivery_failed` لا تظهر على الموقع أبداً.
- فشل النسخ لا يُفشل التسليم، والـcron اليومي (05:00 UTC) يرمّم أي طلب مؤكد ناقص.
- حساب الدخول عبر Telegram يرى مشترياته (يطابق `orders.telegram_id`). حساب البريد لا يراها لأن طلبات المتجر بلا بريد.
- طلبات البوت القديم عبر `POST /api/orders` تبقى كما هي برموزها.

## الدفع أونلاين عبر وايل
يظهر زر «ادفع الآن» بعد إتمام الطلب بالبوت، والتسليم تلقائي. البوت يصدّق فقط حالة الرابط التي يسألها من وايل بنفسه (الويب هوك وصفحة الرجوع مجرد تنبيه)، وفحص كل 5 دقائق يلتقط من أغلق المتصفح. الدفع اليدوي بالإيصال باقٍ كما هو.
1. طبّق الهجرة `0018_wayl_links.sql` (d1-migrate.yml).
2. أضف السر `WAYL_API_KEY` من لوحة Cloudflare: Workers ← hayali-reviews ← Settings ← Variables and Secrets. لا تضعه بالمستودع ولا بالمحادثة.
3. انشر (deploy-worker.yml). مع `WAYL_ENV="test"` يظهر الزر للمالك فقط.
4. بعد تجربة ناجحة غيّرها إلى `"live"` في `wrangler.toml` وانشر ثانية.

## النسخ الاحتياطي والتحقق من R2
- **النسخة الاحتياطية محلية فقط** (`scripts/d1-backup.mjs`): تحتوي بريد زبائن وطلبات وجلسات، فلا ترفعها إلى أي مكان عام. تُسجَّل بجانبها علامة Time Travel للرجوع (الاسترجاع يكتب فوق الحالة الحالية ويحتاج موافقة صريحة).
- **R2** (`scripts/verify-r2-assets.mjs`، قراءة فقط): المتوقع 534 كائناً: 26 ملف منتج و16 غلافاً و4 عينات و488 صفحة قارئ.

## الاختبار
`cd worker && npm test` (يستخدم SQLite حقيقية تُطبَّق عليها كل الترحيلات `0001` إلى `0012` وTelegram وR2 وهميين). تغطي الاختبارات: حماية الـwebhook والطلبات والكوبونات والإيصالات والتسليم والقارئ وحدود المعدل والـcron، وربط الطلبات بالموقع، وأدوات النسخ الاحتياطي والترحيل الواحد والتحقق من R2، وسياسة الإصدار (لا artifacts ولا أسرار في الملفات ولا نشر تلقائي).
