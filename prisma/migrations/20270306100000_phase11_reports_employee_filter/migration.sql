-- The filter for the employee in RPT-14 (Employee Productivity), RPT-21 (Audit Trail: the person who acted) and RPT-23
-- (targets of this person), P11-B214. Only data of the platform's reports; safe to run twice.
UPDATE "report_definitions"
   SET "pickers" = array_append("pickers", 'EMPLOYEE'), "updated_at" = CURRENT_TIMESTAMP
 WHERE "code" IN ('RPT-14', 'RPT-21', 'RPT-23') AND NOT ('EMPLOYEE' = ANY("pickers"));

UPDATE "report_definitions"
   SET "descriptions" = '{"en":"Shows entries by or about people in your area. Exact locations, phone numbers and e-mail addresses are hidden. The employee filter finds what that person did.","hi":"आपके क्षेत्र के लोगों द्वारा या उनके बारे में प्रविष्टियाँ दिखाता है। सटीक स्थान, फ़ोन नंबर और ई-मेल पते छिपे रहते हैं। कर्मचारी फ़िल्टर उस व्यक्ति के किए काम दिखाता है।","mr":"तुमच्या क्षेत्रातील लोकांनी केलेल्या किंवा त्यांच्याबद्दलच्या नोंदी दाखवते. अचूक ठिकाणे, फोन नंबर आणि ई-मेल पत्ते लपवलेले असतात. कर्मचारी फिल्टर त्या व्यक्तीने केलेल्या कृती दाखवतो."}'::jsonb,
       "updated_at" = CURRENT_TIMESTAMP
 WHERE "code" = 'RPT-21';
