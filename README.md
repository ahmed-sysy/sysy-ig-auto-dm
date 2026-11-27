# Sysy IG Auto-DM — بديل ManyChat مجاني 100% (24/7 على Cloudflare Workers + Meta Official API)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Cost: $0/month](https://img.shields.io/badge/Cost-%240%2Fmonth-brightgreen.svg)](#)
[![Meta Official API](https://img.shields.io/badge/API-Meta%20Graph%20v21.0-1877F2.svg)](#)

نظام سحابي مفتوح المصدر للرد التلقائي على تعليقات إنستجرام وإرسال رسائل خاصة (DM) على هيئة **بطاقة بزر رسمي (Generic Template Button Card)** — يعمل **24/7** مجاناً بالكامل حتى عند إغلاق جهازك، وتُدار قواعده بالكامل من **Google Sheets** خلال ثوانٍ دون تعديل الكود أو استخراج `media_id`.

📖 **الدليل العربي التفصيلي خطوة بخطوة (مع برومبت حل الأعطال والمقارنة الكاملة):**
[بديل ManyChat مجاني 100%: نظام رد تلقائي لإنستجرام يعمل 24/7 (2026) — نادي القراءة العملية](https://www.prceg.com/2026/11/free-manychat-alternative.html)

---

## ✨ المميزات الرئيسية | Key Features

- **مجاني 100% ($0 شهرياً):** يعمل على الخطة المجانية في Cloudflare Workers (100,000 طلب يومياً) وWorkers KV وGoogle Sheets.
- **رسمي وآمن تماماً:** مبني على **Meta Official Instagram Graph API (`v21.0`)** في وضع Development Mode لحسابك الشخصي أو التجاري — لا يطلب كلمة مرور حسابك ولا يستخدم أدوات أتمتة متصفح مخالفة.
- **بطاقة DM بزر رسمي (Button Card):** عند وجود رابط داخل الرسالة، يُرسل بطاقة تفاعلية بزر أنيق (`افتح الدليل الآن`) لتجنب فلاتر السبام للروابط النصية المجردة.
- **اكتشاف تلقائي لأحدث الريلز:** يفحص أحدث 3 ريلز خلال نافذة ميتا الرسمية (7 أيام) تلقائياً — **لا حاجة لـ `media_id`** مع كل منشور جديد.
- **حماية مضمونة ضد التكرار وسقف ميتا:**
  - يحفظ التعليقات المُعالَجة والمستخدمين لكل ريل داخل `STATE_KV` (تخزين حتى 3,000 معرف).
  - يتجاهل تلقائياً تعليقاتك الشخصية أو أي تعليق سبق أن رددت عليه يدوياً.
  - سقف أمان مضبوط: `5` إرسالات كحد أقصى في الدورة الواحدة، و`60` رسالة DM/ساعة، وتهدئة تلقائية لمدة `15` دقيقة (`Auto-Cooldown`) عند أي إشارة Rate Limit (`#4` / `#17` / `#32` / `#613`).
- **ردود عامة متنوعة:** يختار رداً عاماً عشوائياً تحت التعليق من مصفوفة `PUBLIC_REPLIES`.

---

## 🗂️ هيكل المستودع | Repository Structure

```text
├── worker.js                 # كود Cloudflare Worker الكامل (532 سطر)
├── wrangler.jsonc            # ملف إعدادات Cloudflare Workers وCron وKV
├── ig_rules_template.csv     # قالب جدول القواعد الجاهز للاستيراد في Google Sheets
├── LICENSE                   # رخصة MIT مفتوحة المصدر
├── .gitignore                # حماية ملفات الأسرار المحلية (.dev.vars / .wrangler)
└── README.md                 # دليل التشغيل والتوثيق
```

---

## 📊 أعمدة لوحة التحكم في Google Sheets (`ig_rules_template.csv`)

| العمود | الاسم | الوظيفة | مثال |
| :--- | :--- | :--- | :--- |
| **A** | `keywords` | الكلمات المفتاحية مفصولة بفاصلة إنجليزية أو عربية (يدعم تطبيع الهمزات والتاء المربوطة) | `"يوتيوب, youtube, yt"` |
| **B** | `dm_message` | نص الرسالة + الرابط (أول سطر عنوان البطاقة، السطر الثاني الوصف، والرابط يتحول لزر) | `"الدليل جاهز 👇\nhttps://example.com"` |
| **C** | `active` | تفعيل أو إيقاف القاعدة فوراً (`YES` / `NO`) | `YES` |
| **D** | `media_id` | اختياري — اتركه فارغاً ليعمل على أحدث الريلز تلقائياً | *(فارغ)* |

---

## 🚀 خطوات التثبيت السريعة (15 دقيقة)

### 1) إعداد تطبيق Meta الرسمي
1. افتح [Meta for Developers](https://developers.facebook.com/apps/) وأنشئ تطبيقاً جديداً.
2. اختر Use Case: **`Manage messaging & content on Instagram`** ثم ادخل إلى **`API setup with Unified login`** (مع ربط Business Portfolio).
3. أنشئ **Permanent System-User Access Token** مع صلاحيات:
   - `instagram_business_basic`
   - `instagram_business_manage_comments`
   - `instagram_business_manage_messages`
4. احتفظ برقم حسابك **`IG_USER_ID`** واسم المستخدم **`OWN_USERNAME`**.

### 2) تجهيز Google Sheet ونشره كـ CSV
1. أنشئ جدولاً جديداً في Google Sheets واستورد `ig_rules_template.csv` (أو اكتب الأعمدة الأربعة: `keywords`, `dm_message`, `active`, `media_id`).
2. من القائمة العلوية: **File → Share → Publish to web**.
3. اختر الورقة (`Sheet1`)، وغير الصيغة إلى **`Comma-separated values (.csv)`**، ثم انسخ الرابط الناتج (`SHEET_CSV_URL`).

### 3) إنشاء Workers KV ونشر الـ Worker على Cloudflare
يمكنك النشر عبر لوحة تحكم Cloudflare مباشرة أو عبر Wrangler CLI:

```bash
# 1. إنشاء مساحة تخزين KV
npx wrangler kv namespace create STATE_KV

# 2. ضع رقم الـ KV ID في wrangler.jsonc ثم أضف المتغيرات السرية:
npx wrangler secret put IG_ACCESS_TOKEN
npx wrangler secret put ADMIN_SECRET

# 3. النشر الفوري
npx wrangler deploy
```

> **عند النشر عبر لوحة Cloudflare Dashboard:**
> - أنشئ Namespace باسم `ig_auto_dm_state` من **Storage & databases → KV**.
> - أنشئ Worker باسم `sysy-ig-auto-dm`، والصق محتوى `worker.js` ثم اضغط **Deploy**.
> - من **Settings → Bindings** اربط `STATE_KV` بـ `ig_auto_dm_state`.
> - من **Settings → Variables and Secrets** أضف:
>   - `IG_ACCESS_TOKEN` *(Secret)*
>   - `ADMIN_SECRET` *(Secret)*
>   - `IG_USER_ID` *(Text)*
>   - `OWN_USERNAME` *(Text)*
>   - `SHEET_CSV_URL` *(Text)*
> - من **Settings → Trigger Events → Cron Triggers** أضف الجدول: `*/5 * * * *`.

### 4) الفحص والاختبار الآمن قبل الإطلاق
افتح الروابط التالية في متصفحك بعد استبدال نطاق الـ Worker وكلمة السر:

1. **فحص الاتصال والقواعد (`0` رسائل مرسلة):**
   `https://sysy-ig-auto-dm.<your-subdomain>.workers.dev/status?secret=YOUR_ADMIN_SECRET`
2. **محاكاة جافة (`Dry-Run` — بدون إرسال فعلي):**
   `https://sysy-ig-auto-dm.<your-subdomain>.workers.dev/run?dry=1&secret=YOUR_ADMIN_SECRET`
3. **اختبار حقيقي لرسالة واحدة فقط:**
   `https://sysy-ig-auto-dm.<your-subdomain>.workers.dev/run?max=1&secret=YOUR_ADMIN_SECRET`

---

## 🔒 تنبيه أمان مهم
**لا ترفع أبداً** التوكن (`IG_ACCESS_TOKEN`) أو كلمة سر الإدارة (`ADMIN_SECRET`) إلى أي مستودع عام على GitHub. استخدم دائماً Cloudflare Secrets.

## 📄 الرخصة
مفتوح المصدر برخصة **MIT** — يمكنك التعديل والاستخدام بحرية لحساباتك ومشاريعك.
