/**
 * Texts of a report file that the report itself does not have (PHASE11_CONTRACT §6.1, §10), in the language of the job.
 * The sentences of §10 are those of the screens, word for word, so a file and a screen say the same.
 */
export type FileLang = 'en' | 'hi' | 'mr';
type T = Record<FileLang, string>;
const t = (en: string, hi: string, mr: string): T => ({ en, hi, mr });

export const FILE_TEXTS = {
  period: t('Period', 'अवधि', 'कालावधी'),
  nodeId: t('Reporting line', 'रिपोर्टिंग लाइन', 'रिपोर्टिंग लाइन'),
  territoryNodeId: t('Territory', 'क्षेत्र', 'क्षेत्र'),
  teamId: t('Team', 'टीम', 'टीम'),
  userId: t('Employee', 'कर्मचारी', 'कर्मचारी'),
  customerId: t('Customer', 'ग्राहक', 'ग्राहक'),
  beatId: t('Beat', 'बीट', 'बीट'),
  search: t('Search', 'खोज', 'शोध'),
  inactive: t('Inactive people', 'निष्क्रिय लोग', 'निष्क्रिय लोक'),
  included: t('Included', 'शामिल', 'समाविष्ट'),
  yes: t('Yes', 'हाँ', 'हो'),
  no: t('No', 'नहीं', 'नाही'),
  // §4.2d: beside a METERS column, whether the real distance is more than the number
  moreThanDistance: t('More than this distance', 'इस दूरी से अधिक', 'या अंतरापेक्षा जास्त'),
  order: t('Order', 'क्रम', 'क्रम'),
  reordered: t(
    'In the standard order of the report, because the period is longer than one week',
    'रिपोर्ट के सामान्य क्रम में, क्योंकि अवधि एक सप्ताह से लंबी है',
    'अहवालाच्या नेहमीच्या क्रमाने, कारण कालावधी एका आठवड्यापेक्षा मोठा आहे',
  ),
  hiddenFields: t('Columns left out', 'छोड़े गए कॉलम', 'वगळलेले कॉलम'),
  note: t('Note', 'टिप्पणी', 'टीप'),
  total: t('Total', 'कुल', 'एकूण'),
  // a filter value of a shared view that only its owner may read (§5.4, P11-B140)
  hidden: t('Hidden', 'छिपा हुआ', 'लपवलेले'),
  // §10
  building: t('These figures are still being prepared', 'ये आँकड़े अभी तैयार हो रहे हैं', 'हे आकडे अजून तयार होत आहेत'),
  retention: t(
    'Location figures this old are no longer kept',
    'इतने पुराने लोकेशन आँकड़े अब नहीं रखे जाते',
    'इतके जुने लोकेशन आकडे आता ठेवले जात नाहीत',
  ),
  noBase: t('Nothing to count yet', 'अभी गिनने के लिए कुछ नहीं है', 'अजून मोजण्यासारखे काही नाही'),
  hiddenOnly: t(
    "Only people you can't see here had a value",
    'केवल उन लोगों का डेटा था जिन्हें आप यहाँ नहीं देख सकते',
    'फक्त तुम्ही इथे पाहू शकत नसलेल्या लोकांचा डेटा होता',
  ),
  targetPartial: t(
    "No achievement here, because some people in this target can't be seen by you",
    'यहाँ उपलब्धि नहीं दिखाई जाती, क्योंकि इस लक्ष्य के कुछ लोगों को आप नहीं देख सकते',
    'इथे साध्य दाखवले जात नाही, कारण या लक्ष्यातील काही लोक तुम्ही पाहू शकत नाही',
  ),
  plannedWholeMonths: t(
    'Planned is set for whole months, not for shorter periods.',
    'नियोजित संख्या पूरे महीनों के लिए तय होती है, छोटी अवधि के लिए नहीं।',
    'नियोजित संख्या पूर्ण महिन्यांसाठी ठरते, त्यापेक्षा लहान कालावधीसाठी नाही.',
  ),
  targetNotOpen: t(
    "You can't see the figures of this target",
    'आप इस लक्ष्य के आँकड़े नहीं देख सकते',
    'या लक्ष्याचे आकडे तुम्ही पाहू शकत नाही',
  ),
  // §13.B6a "Who opens the rows": the screen's insights.reports.hiddenWhy.* (English word for word; LEFT first)
  hiddenLeft: t(
    'Work of people who left is in the figures but not in this list.',
    'छोड़कर जा चुके लोगों का काम आँकड़ों में है, पर इस सूची में नहीं।',
    'सोडून गेलेल्या लोकांचे काम आकड्यांत आहे, पण या यादीत नाही.',
  ),
  hiddenNotVisible: t(
    'Work of people you can’t see here is in the figures but not in this list.',
    'जिन लोगों को आप यहाँ नहीं देख सकते, उनका काम आँकड़ों में है, पर इस सूची में नहीं।',
    'तुम्ही इथे पाहू शकत नसलेल्या लोकांचे काम आकड्यांत आहे, पण या यादीत नाही.',
  ),
  structureChangedAfterClosure: t(
    'The team structure was corrected after this week was closed. The totals here can differ from the closed figures.',
    'यह सप्ताह बंद होने के बाद टीम की संरचना सुधारी गई। यहाँ के कुल आँकड़े बंद किए गए आँकड़ों से अलग हो सकते हैं।',
    'हा आठवडा बंद झाल्यानंतर टीमची रचना दुरुस्त केली गेली. इथल्या बेरजा बंद केलेल्या आकड्यांपेक्षा वेगळ्या असू शकतात.',
  ),
  // the totals carry `changedSinceClosure`: work of people whom the closure did not count is in their rows only (P11-B111)
  totalsOfClosure: t(
    'Figures were changed after this week was closed. The totals are those of the closed week, so the rows can add up to something else.',
    'यह सप्ताह बंद होने के बाद आँकड़े बदले हैं। कुल आँकड़े बंद सप्ताह के हैं, इसलिए पंक्तियों का जोड़ अलग हो सकता है।',
    'हा आठवडा बंद झाल्यानंतर आकडे बदलले आहेत. बेरजा बंद आठवड्याच्या आहेत, त्यामुळे ओळींची बेरीज वेगळी असू शकते.',
  ),
} as const;

/**
 * Texts of a report's file job for the lists of the clients: while it waits (`waiting`) and why it was not made
 * (`insights.export.reason.<code>`). Only those that come from reports; the others are those of every export.
 */
export const WAITING_TEXTS = {
  REPORT_BUILDING: t(
    'The figures of this period are still being prepared. The file is made by itself as soon as they are ready.',
    'इस अवधि के आँकड़े अभी तैयार हो रहे हैं। तैयार होते ही फ़ाइल अपने आप बन जाएगी।',
    'या कालावधीचे आकडे अजून तयार होत आहेत. ते तयार होताच फाइल आपोआप तयार होईल.',
  ),
} as const;

/** Why a file of a report was not made (the job's reason), for the same lists. */
export const FAILED_TEXTS = {
  REPORT_BUILDING: t(
    'The figures of this period were still being prepared after several hours. Try again later.',
    'कई घंटों बाद भी इस अवधि के आँकड़े तैयार हो रहे थे। बाद में फिर से कोशिश करें।',
    'अनेक तासांनंतरही या कालावधीचे आकडे तयार होत होते. नंतर पुन्हा प्रयत्न करा.',
  ),
} as const;

/** Why a cell or a total is empty (report reasons, §4.1) → the sentence of §10. */
export const REASON_TEXT: Record<string, keyof typeof FILE_TEXTS> = {
  BUILDING: 'building',
  RETENTION: 'retention',
  NO_BASE: 'noBase',
  SCOPE: 'hiddenOnly',
  PARTIAL: 'targetPartial',
  NOT_OPEN: 'targetNotOpen',
  WHOLE_MONTHS: 'plannedWholeMonths',
};

export const langOf = (locale: string): FileLang => (locale === 'hi' || locale === 'mr' ? locale : 'en');
export const fileText = (key: keyof typeof FILE_TEXTS, locale: string): string => FILE_TEXTS[key][langOf(locale)];

/** The operators of a filter of the builder (§5.3) as a file names them; `{n}`: the number of `lastDays` */
export const OPERATOR_TEXTS: Record<string, T> = {
  eq: t('is', 'है', 'आहे'),
  neq: t('is not', 'नहीं है', 'नाही'),
  in: t('is one of', 'इनमें से एक', 'यापैकी एक'),
  notIn: t('is none of', 'इनमें से कोई नहीं', 'यापैकी एकही नाही'),
  contains: t('contains', 'में शामिल है', 'मध्ये आहे'),
  startsWith: t('starts with', 'से शुरू होता है', 'ने सुरू होते'),
  gt: t('more than', 'से अधिक', 'पेक्षा जास्त'),
  gte: t('at least', 'कम से कम', 'किमान'),
  lt: t('less than', 'से कम', 'पेक्षा कमी'),
  lte: t('at most', 'अधिकतम', 'जास्तीत जास्त'),
  between: t('between', 'के बीच', 'दरम्यान'),
  isEmpty: t('is empty', 'खाली है', 'रिकामे आहे'),
  isNotEmpty: t('is not empty', 'खाली नहीं है', 'रिकामे नाही'),
  lastDays: t('in the last {n} days', 'पिछले {n} दिनों में', 'मागील {n} दिवसांत'),
  thisWeek: t('this week', 'इस सप्ताह', 'या आठवड्यात'),
  thisMonth: t('this month', 'इस महीने', 'या महिन्यात'),
};
export const operatorText = (op: string, locale: string): string => OPERATOR_TEXTS[op]?.[langOf(locale)] ?? op;
