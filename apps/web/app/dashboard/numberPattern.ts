// Shared "what counts as a number" pattern between the highlighters (SummaryText,
// QaAnswerText) and parseCiteBindings, so the highlighting and the citation
// parser can never drift apart on where a number starts and ends. A comma counts
// only between two digits, the one after a number belongs to the sentence.
export const NUMBER_PATTERN =
  /(\$\d+(?:,\d+)*(?:\.\d+)?[KMBkmb]?|\d+(?:,\d+)*(?:\.\d+)?%)/g;
