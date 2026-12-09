# تشغيل المشروع خارج Manus

## مهم قبل النقل

هذا الملف يحتوي على الكود فقط. بيانات الحسابات والأرقام والرسائل والأرباح موجودة في MySQL وليست داخل Git أو ZIP. لا تنشئ قاعدة بيانات جديدة إذا كنت تريد الحفاظ على البيانات الحالية. استخدم تصديرًا كاملًا لقاعدة البيانات الحالية ثم استورده في قاعدة MySQL الجديدة.

## رفع المشروع إلى GitHub

1. فك ضغط المشروع.
2. أنشئ مستودعًا خاصًا على GitHub.
3. ارفع محتويات مجلد المشروع، بما فيها `package.json` و`pnpm-lock.yaml` و`Dockerfile`.
4. لا ترفع ملف `.env` أو أي مفتاح API. استخدم `.env.example` كنموذج فقط.

## متطلبات الاستضافة

المشروع ليس موقعًا static فقط. يحتاج استضافة Node.js تعمل بخادم دائم، وقاعدة MySQL خارجية. GitHub Pages لا تشغّل Express أو عمليات جلب الرسائل من مزودي SMS؛ استخدم استضافة تدعم Docker أو Node.js مثل Railway أو Render أو Fly.io أو VPS.

## متغيرات البيئة

انسخ `.env.example` إلى `.env` في بيئة التشغيل، ثم ضع القيم الحقيقية:

- `DATABASE_URL`: رابط MySQL.
- `MCB_ADMIN_USERNAME` و`MCB_ADMIN_PASSWORD`: بيانات المالك الجديدة.
- مفاتيح مزودي SMS: ضع كل مفتاح في المتغير المطابق له.
- لا تضع الأسرار في GitHub أو داخل الكود.

## التشغيل باستخدام Docker

```bash
docker build -t mcb-sms .
docker run --env-file .env -p 3000:3000 mcb-sms
```

## التشغيل مباشرة على Node.js

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
pnpm start
```

## قاعدة البيانات

بعد إنشاء قاعدة MySQL وتعيين `DATABASE_URL`، شغّل:

```bash
pnpm db:migrate
```

الجداول الإضافية الخاصة باللوحة ومزودي SMS تُنشأ تلقائيًا عند أول تشغيل للمسارات الخاصة بها.

لنسخ البيانات من الخادم القديم:

```bash
mysqldump --single-transaction --routines --triggers -h OLD_HOST -u OLD_USER -p OLD_DATABASE > mcb-sms-backup.sql
mysql -h NEW_HOST -u NEW_USER -p NEW_DATABASE < mcb-sms-backup.sql
```

نفّذ النسخ قبل إيقاف الخادم القديم، ثم اختبر الدخول والرسائل والأرقام والأرباح على الخادم الجديد. لا تحذف قاعدة البيانات القديمة حتى تتأكد من نجاح النقل.

## مسارات API بعد التشغيل

- المستخدم: `/api/user/messages` مع `X-API-Key` الخاص بالمستخدم، ويعرض رسائل أرقامه فقط.
- المالك: `/api/owner/messages` مع مفتاح Owner API المنفصل.
- فحص الخدمة: `/api/health`.
