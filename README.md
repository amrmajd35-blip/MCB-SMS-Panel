# MCB SMS PANEL

لوحة MCB SMS مبنية باستخدام React وExpress وDrizzle وMySQL. تحتوي النسخة على إدارة الحسابات والأرقام والرسائل والأرباح، تكامل مزودي SMS، Owner API، وUser API مع عزل رسائل كل مستخدم حسب أرقامه.

## التشغيل السريع

```bash
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env
# عدّل قيم .env قبل التشغيل
pnpm db:migrate
pnpm build
pnpm start
```

للتشغيل المحلي أثناء التطوير:

```bash
pnpm dev
```

اقرأ [DEPLOYMENT.md](./DEPLOYMENT.md) قبل رفع المشروع إلى GitHub أو نقله إلى استضافة أخرى. GitHub Pages لا تشغّل الخادم الخلفي؛ استخدم استضافة Node.js أو Docker مع MySQL.

## الفحوصات

```bash
pnpm check
pnpm test
pnpm build
```

لا توجد مفاتيح API أو كلمات مرور حقيقية داخل هذه الحزمة. ضعها في متغيرات البيئة على الاستضافة فقط.
