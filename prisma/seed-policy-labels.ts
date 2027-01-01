/**
 * Hindi / Marathi labels of the policy fields (Phase 10, PHASE10_CONTRACT §7.1 — GAPS "policy labels hi / mr"). The
 * English label stays in seed-policy.ts; `policyFieldRow` merges these into `policy_fields.labels`. Units are shown by
 * the clients from `unit`, so they are not part of the label. A path missing here falls back to English (the spec
 * `policy-labels.spec.ts` keeps this list complete).
 */
export const POLICY_LABELS_HI_MR: Record<string, { hi: string; mr: string }> = {
  'gps.mode': { hi: 'ट्रैकिंग मोड', mr: 'ट्रॅकिंग मोड' },
  'gps.periodicMinutes': { hi: 'नियमित अंतराल', mr: 'नियमित अंतर' },
  'gps.liveSeconds': { hi: 'लाइव अंतराल', mr: 'लाइव्ह अंतर' },
  'gps.workWindowOnly': { hi: 'केवल काम के समय में ट्रैक करें', mr: 'फक्त कामाच्या वेळेत ट्रॅक करा' },
  'gps.mockLocationAction': { hi: 'नकली लोकेशन पकड़ी गई', mr: 'बनावट स्थान आढळले' },
  'attendance.selfieRequired': { hi: 'चेक-इन पर सेल्फ़ी', mr: 'चेक-इनला सेल्फी' },
  'attendance.geofenceRequired': { hi: 'जियोफ़ेंस जाँच', mr: 'जिओफेन्स तपासणी' },
  'attendance.geofenceAnchor': { hi: 'जियोफ़ेंस का केंद्र', mr: 'जिओफेन्सचा केंद्रबिंदू' },
  'attendance.geofenceRadiusM': { hi: 'जियोफ़ेंस त्रिज्या', mr: 'जिओफेन्स त्रिज्या' },
  'attendance.offlineAllowed': { hi: 'ऑफ़लाइन उपस्थिति', mr: 'ऑफलाइन उपस्थिती' },
  'attendance.autoCheckoutTime': { hi: 'अपने-आप चेक-आउट का समय', mr: 'आपोआप चेक-आउटची वेळ' },
  'attendance.lateGraceMin': { hi: 'देरी की छूट', mr: 'उशिराची सवलत' },
  'attendance.halfDayMinHours': { hi: 'इससे कम पर आधा दिन', mr: 'यापेक्षा कमी असल्यास अर्धा दिवस' },
  'attendance.fullDayMinHours': { hi: 'इतने से पूरा दिन', mr: 'इतक्यापासून पूर्ण दिवस' },
  'attendance.correctionWindowDays': { hi: 'सुधार की अवधि', mr: 'दुरुस्तीची मुदत' },
  'attendance.startFieldWorkStep': {
    hi: 'चेक-इन के बाद "फ़ील्ड काम शुरू करें" चरण',
    mr: 'चेक-इननंतर "फील्ड काम सुरू करा" पायरी',
  },
  'visit.radiusM': { hi: 'चेक-इन त्रिज्या', mr: 'चेक-इन त्रिज्या' },
  'visit.outOfRadiusAction': { hi: 'त्रिज्या से बाहर', mr: 'त्रिज्येबाहेर' },
  'visit.allowUnplanned': { hi: 'बिना योजना की विज़िट की अनुमति', mr: 'नियोजनाबाहेरील भेटींना परवानगी' },
  'visit.unplannedNeedsApproval': {
    hi: 'बिना योजना की विज़िट को अनुमोदन चाहिए',
    mr: 'नियोजनाबाहेरील भेटींना मंजुरी लागते',
  },
  'visit.minDurationMin': { hi: 'न्यूनतम अवधि', mr: 'किमान कालावधी' },
  'visit.photoRequired': { hi: 'फ़ोटो ज़रूरी', mr: 'फोटो आवश्यक' },
  'visit.signatureRequired': { hi: 'ग्राहक के हस्ताक्षर ज़रूरी', mr: 'ग्राहकाची सही आवश्यक' },
  'visit.customerOtp': { hi: 'ग्राहक OTP पुष्टि (भविष्य में)', mr: 'ग्राहक OTP पुष्टी (भविष्यात)' },
  'beat.approvalRequired': { hi: 'प्लान को अनुमोदन चाहिए', mr: 'प्लॅनला मंजुरी लागते' },
  'beat.lockTime': { hi: 'लॉक का समय', mr: 'लॉकची वेळ' },
  'beat.lockDaysBefore': { hi: 'शुरुआत से इतने दिन पहले लॉक', mr: 'सुरुवातीच्या इतके दिवस आधी लॉक' },
  'beat.allowAdhoc': { hi: 'अचानक के पड़ाव की अनुमति', mr: 'अचानक थांब्यांना परवानगी' },
  'beat.maxStopsPerDay': { hi: 'प्रति दिन अधिकतम पड़ाव', mr: 'दररोज कमाल थांबे' },
  'device.maxDevicesPerUser': { hi: 'प्रति उपयोगकर्ता डिवाइस', mr: 'प्रति वापरकर्ता डिव्हाइस' },
  'device.bindingRequired': { hi: 'डिवाइस बाइंडिंग', mr: 'डिव्हाइस बाइंडिंग' },
  'device.biometricUnlock': { hi: 'बायोमेट्रिक अनलॉक', mr: 'बायोमेट्रिक अनलॉक' },
  'customer.onboardingNeedsVerification': {
    hi: 'मोबाइल से जोड़े गए ग्राहकों का सत्यापन ज़रूरी',
    mr: 'मोबाइलवरून जोडलेल्या ग्राहकांची पडताळणी आवश्यक',
  },
  'customer.duplicateRadiusM': { hi: 'डुप्लिकेट जाँच त्रिज्या', mr: 'डुप्लिकेट तपासणी त्रिज्या' },
  'customer.fuzzyNameMatch': { hi: 'मिलते-जुलते नामों का मिलान', mr: 'मिळत्याजुळत्या नावांची जुळणी' },
  'notification.quietHoursStart': { hi: 'शांत समय से', mr: 'शांत वेळ पासून' },
  'notification.quietHoursEnd': { hi: 'शांत समय तक', mr: 'शांत वेळ पर्यंत' },
  'notification.dailyDigestEmail': { hi: 'दैनिक सारांश ई-मेल', mr: 'दैनिक सारांश ई-मेल' },
  'gps.trackingDays': { hi: 'ट्रैकिंग के दिन', mr: 'ट्रॅकिंगचे दिवस' },
  'gps.trackingStart': { hi: 'ट्रैकिंग से', mr: 'ट्रॅकिंग पासून' },
  'gps.trackingEnd': { hi: 'ट्रैकिंग तक', mr: 'ट्रॅकिंग पर्यंत' },
  'gps.accuracyThresholdM': {
    hi: 'सटीकता सीमा (इससे कम सटीक पॉइंट चिह्नित होते हैं)',
    mr: 'अचूकता मर्यादा (यापेक्षा कमी अचूक बिंदू चिन्हांकित होतात)',
  },
  'overrides.roleLayerEnabled': { hi: 'भूमिका नीति बदलाव की अनुमति', mr: 'भूमिका धोरण बदलांना परवानगी' },
  'overrides.employeeLayerEnabled': {
    hi: 'कर्मचारी नीति बदलाव की अनुमति',
    mr: 'कर्मचारी धोरण बदलांना परवानगी',
  },
  'customer.duplicateNameThreshold': { hi: 'डुप्लिकेट नाम समानता', mr: 'डुप्लिकेट नाव साम्य' },
  'customer.weakAccuracyM': {
    hi: 'इससे ऊपर कमज़ोर GPS सटीकता की चेतावनी',
    mr: 'यापेक्षा जास्त असल्यास कमकुवत GPS अचूकतेची सूचना',
  },
  'customer.maxContacts': { hi: 'प्रति ग्राहक संपर्क', mr: 'प्रति ग्राहक संपर्क' },
  'planning.maxVisitsPerDay': { hi: 'प्रति दिन योजनाबद्ध विज़िट (क्षमता)', mr: 'दररोज नियोजित भेटी (क्षमता)' },
  'planning.allowDuplicateVisits': {
    hi: 'एक ग्राहक की एक दिन में दो विज़िट की अनुमति',
    mr: 'एका ग्राहकाला एका दिवशी दोन भेटींना परवानगी',
  },
  'planning.reapproveOnEdit': {
    hi: 'स्वीकृत प्लान बदलने पर फिर से अनुमोदन',
    mr: 'मंजूर प्लॅन बदलल्यास पुन्हा मंजुरी',
  },
  'planning.employeeCreatesWeeklyPlan': {
    hi: 'कर्मचारी अपना साप्ताहिक प्लान बना सकते हैं',
    mr: 'कर्मचारी स्वतःचा साप्ताहिक प्लॅन बनवू शकतात',
  },
  'planning.fieldCanProposeChanges': {
    hi: 'फ़ील्ड उपयोगकर्ता प्लान बदलाव सुझा सकते हैं',
    mr: 'फील्ड वापरकर्ते प्लॅन बदल सुचवू शकतात',
  },
  'planning.carryForwardEscalateAfter': {
    hi: 'इतनी बार आगे बढ़ाने के बाद ऊपर भेजें',
    mr: 'इतक्या वेळा पुढे ढकलल्यानंतर वरिष्ठांकडे पाठवा',
  },
  'planning.presentNoVisitCutoff': {
    hi: 'उपस्थित पर कोई विज़िट नहीं — जाँच का समय',
    mr: 'उपस्थित पण भेट नाही — तपासणीची वेळ',
  },
  'planning.weekCloseTime': { hi: 'सप्ताह बंद करने का समय (अंतिम दिन)', mr: 'आठवडा बंद करण्याची वेळ (शेवटचा दिवस)' },
  'planning.issueSlaHours': { hi: 'समस्या का जवाब इतने समय में', mr: 'अडचणीला उत्तर इतक्या वेळेत' },
  'planning.syncPullWindowDays': {
    hi: 'फ़ोन इतने दिन पहले खत्म हुए प्लान रखता है',
    mr: 'फोन इतके दिवस आधी संपलेले प्लॅन ठेवतो',
  },
  'planning.pendingLookbackDays': {
    hi: 'पिछले इतने दिनों की योजनाबद्ध विज़िट लंबित मानें',
    mr: 'मागील इतक्या दिवसांच्या नियोजित भेटी प्रलंबित माना',
  },
  'planning.closureLookbackDays': {
    hi: 'खत्म हुए सप्ताह इतने दिन देर तक बंद करें',
    mr: 'संपलेले आठवडे इतके दिवस उशिरापर्यंत बंद करा',
  },
  'planning.absenceMaxDays': {
    hi: 'एक बार में दर्ज की जा सकने वाली सबसे लंबी अनुपस्थिति',
    mr: 'एकाच वेळी नोंदवता येणारी सर्वात मोठी अनुपस्थिती',
  },
  'planning.replanSuggestions': {
    hi: 'हर प्रभावित विज़िट के लिए सुझाए गए साथी',
    mr: 'प्रत्येक प्रभावित भेटीसाठी सुचवलेले सहकारी',
  },
  'planning.commitmentOverTarget': { hi: 'लक्ष्य से ऊपर मासिक प्रतिबद्धता', mr: 'लक्ष्यापेक्षा जास्त मासिक वचनबद्धता' },
  'files.pendingUploadHours': {
    hi: 'इतने समय में अपलोड न हुआ सबूत गायब माना जाएगा',
    mr: 'इतक्या वेळेत अपलोड न झालेला पुरावा गहाळ मानला जाईल',
  },
  'attendance.outsideGeofenceAction': { hi: 'जियोफ़ेंस के बाहर चेक-इन', mr: 'जिओफेन्सबाहेर चेक-इन' },
  'attendance.trackBreaks': { hi: 'ब्रेक ट्रैक करें', mr: 'विश्रांती ट्रॅक करा' },
  'attendance.clockSkewToleranceMin': { hi: 'फ़ोन घड़ी का स्वीकार्य अंतर', mr: 'फोनच्या घड्याळातील मान्य फरक' },
  'attendance.selfieMissingAction': { hi: 'ज़रूरी सेल्फ़ी के बिना चेक-इन', mr: 'आवश्यक सेल्फीशिवाय चेक-इन' },
  'attendance.noCheckInCutoff': {
    hi: 'इस समय तक चेक-इन नहीं तो अनुपस्थिति री-प्लानिंग (खाली = बंद)',
    mr: 'या वेळेपर्यंत चेक-इन नसल्यास अनुपस्थिती पुनर्नियोजन (रिकामे = बंद)',
  },
  'leave.allowNegative': { hi: 'शेष से अधिक छुट्टी की अनुमति', mr: 'शिलकीपेक्षा जास्त रजेला परवानगी' },
  'leave.backdateDays': {
    hi: 'पिछले इतने दिनों तक की छुट्टी माँगी जा सकती है',
    mr: 'मागील इतक्या दिवसांपर्यंत रजा मागता येते',
  },
  'leave.yearStartMonth': { hi: 'छुट्टी वर्ष इस महीने से शुरू', mr: 'रजा वर्ष या महिन्यापासून सुरू' },
  'gps.offlineAlertMinutes': {
    hi: 'इतने समय तक लोकेशन न मिलने पर मैनेजर को सूचना',
    mr: 'इतका वेळ स्थान न मिळाल्यास व्यवस्थापकाला सूचना',
  },
  'gps.maxSpeedKmh': { hi: 'इससे तेज़ छलाँग अनदेखी करें', mr: 'यापेक्षा वेगवान उड्या दुर्लक्षित करा' },
  'gps.stopRadiusM': { hi: 'ठहराव त्रिज्या', mr: 'थांबा त्रिज्या' },
  'gps.stopMinMinutes': { hi: 'कम से कम इतना रुकने पर ठहराव', mr: 'किमान इतका वेळ थांबल्यास थांबा' },
  'gps.rawRetentionDays': { hi: 'कच्चे लोकेशन पॉइंट इतने समय तक रखें', mr: 'कच्चे स्थान बिंदू इतका काळ ठेवा' },
  'gps.summaryRetentionMonths': {
    hi: 'दूरी और ट्रैकिंग के आँकड़े इतने समय तक रखें',
    mr: 'अंतर आणि ट्रॅकिंगचे आकडे इतका काळ ठेवा',
  },
  'visit.requireAttendance': { hi: 'विज़िट से पहले उपस्थिति चेक-इन', mr: 'भेटीपूर्वी उपस्थिती चेक-इन' },
  'visit.productiveRule': { hi: 'विज़िट उत्पादक तब है जब', mr: 'भेट उत्पादक तेव्हा जेव्हा' },
  'expense.submitWithinDays': {
    hi: 'खर्च इतने दिनों में जमा करें (खर्च के बाद)',
    mr: 'खर्च इतक्या दिवसांत सादर करा (खर्चानंतर)',
  },
  'visit.evidenceMissingAction': {
    hi: 'पूरा करते समय फ़ोटो / हस्ताक्षर गायब',
    mr: 'पूर्ण करताना फोटो / सही गहाळ',
  },
  'visit.shortDurationAction': { hi: 'न्यूनतम अवधि से छोटी विज़िट', mr: 'किमान कालावधीपेक्षा लहान भेट' },
  'expense.approveAboveClaimed': {
    hi: 'अनुमोदक दावे से अधिक राशि स्वीकृत कर सकता है',
    mr: 'मंजूरकर्ता दाव्यापेक्षा जास्त रक्कम मंजूर करू शकतो',
  },
  'files.orphanDays': {
    hi: 'किसी रिकॉर्ड से न जुड़ी फ़ाइलें इतने समय बाद हटाई जाती हैं',
    mr: 'कोणत्याही नोंदीशी न जोडलेल्या फाइल्स इतक्या काळानंतर काढल्या जातात',
  },
  'task.defaultDueTime': {
    hi: 'नए कार्य डिफ़ॉल्ट रूप से इस समय तक (अगले दिन)',
    mr: 'नवीन कामे डीफॉल्टने या वेळेपर्यंत (पुढील दिवशी)',
  },
  'attendance.faceMatch': { hi: 'सेल्फ़ी चेहरा मिलान (भविष्य में)', mr: 'सेल्फी चेहरा जुळणी (भविष्यात)' },
  'tracking.routePlayback': { hi: 'रूट प्लेबैक (भविष्य में)', mr: 'मार्ग प्लेबॅक (भविष्यात)' },
  'tasks.autoEscalate': { hi: 'कार्य अपने-आप ऊपर भेजना (भविष्य में)', mr: 'कामे आपोआप वरिष्ठांकडे (भविष्यात)' },
  'tasks.recurring': { hi: 'दोहराए जाने वाले कार्य (भविष्य में)', mr: 'पुनरावृत्ती होणारी कामे (भविष्यात)' },
  'tasks.subTasks': { hi: 'उप-कार्य (भविष्य में)', mr: 'उप-कामे (भविष्यात)' },
  'notification.digest': { hi: 'सूचना सारांश (भविष्य में)', mr: 'सूचना सारांश (भविष्यात)' },
  'notification.staleAfterHours': {
    hi: 'इससे पुरानी सूचनाएँ पुश न करें',
    mr: 'यापेक्षा जुन्या सूचना पुश करू नका',
  },
  // Phase 11 (§8.6): target shortfall notice
  'targets.shortfallNotify': {
    hi: 'लक्ष्य पीछे रहने पर लोगों को बताएँ',
    mr: 'लक्ष्य मागे पडल्यास लोकांना कळवा',
  },
  'targets.shortfallPoints': {
    hi: 'इससे अधिक पीछे (बीते समय के प्रतिशत अंक)',
    mr: 'यापेक्षा जास्त मागे (गेलेल्या वेळेचे टक्के गुण)',
  },
  'targets.shortfallFromElapsedPct': {
    hi: 'अवधि के इतने हिस्से के बाद से जाँचें',
    mr: 'कालावधीच्या इतक्या भागानंतर तपासा',
  },
  'insights.factsRetentionMonths': {
    hi: 'दैनिक KPI आँकड़े इतने समय तक रखें',
    mr: 'दैनिक KPI आकडे इतका काळ ठेवा',
  },
  'gps.checkInDistanceLimitM': {
    hi: 'लोकेशन की अनुमति के बिना लोगों को दिखने वाली ग्राहक से दूरी, अधिकतम',
    mr: 'लोकेशनची परवानगी नसलेल्यांना दिसणारे ग्राहकापासूनचे अंतर, जास्तीत जास्त',
  },
};
