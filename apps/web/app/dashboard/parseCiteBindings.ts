import { citeTagCapture } from 'shared/constants';
import { splitParagraphs, stripCiteTags, stripStatTags } from '@/lib/hooks/aiStreamProtocol';
import { NUMBER_PATTERN } from './numberPattern';

export interface CiteBinding {
  paragraphIndex: number;
  numberIndex: number;
  statId: string;
}

const isBlank = (text: string) => text.trim() === '';

// Parses the raw summary buffer (tags intact) into paragraph/number-indexed
// citation bindings. Numbers are counted in the text the page shows, because the
// page finds them there: a tag inside or beside a number can't hide it, and a
// category named "50% Off" inside a tag's id can't pass for one.
// A tag binds to a number only when nothing but whitespace sits between them,
// checked before the tag and then after it, since stripInvalidCiteRefs can leave
// a normalized self-closing tag sitting before its number instead of after.
// A repeated id at the same numberIndex binds once, whichever direction it
// came from, so an LLM emitting the same source twice for one number doesn't
// render two identical citation buttons.
export function parseCiteBindings(rawText: string): CiteBinding[] {
  const bindings: CiteBinding[] = [];

  splitParagraphs(rawText).forEach((paragraph, paragraphIndex) => {
    // The capture group makes split() alternate between text and tag ids.
    const pieces = stripStatTags(paragraph).split(citeTagCapture());
    const tags: { at: number; statId: string }[] = [];
    let text = '';
    for (let i = 0; i < pieces.length; i += 2) {
      text += stripCiteTags(pieces[i] ?? '');
      const statId = pieces[i + 1];
      if (statId) tags.push({ at: text.length, statId });
    }

    const hasTagAt = (at: number) => tags.some((tag) => tag.at === at);
    const numbers = Array.from(text.matchAll(NUMBER_PATTERN), (match) => {
      const end = match.index + match[0].length;
      // A comma written between a number and its tag still counts as touching.
      const isCommaBeforeTag = text[end] === ',' && hasTagAt(end + 1) && !hasTagAt(end);
      return { start: match.index, end: isCommaBeforeTag ? end + 1 : end };
    });

    for (const { at, statId } of tags) {
      const next = numbers.findIndex((number) => number.start >= at);
      const last = next === -1 ? numbers.length - 1 : next - 1;
      const lastNumber = numbers[last];
      const nextNumber = numbers[next];

      let numberIndex: number;
      if (lastNumber && isBlank(text.slice(lastNumber.end, at))) numberIndex = last;
      else if (nextNumber && isBlank(text.slice(at, nextNumber.start))) numberIndex = next;
      else continue;

      const isBound = bindings.some(
        (b) => b.paragraphIndex === paragraphIndex && b.numberIndex === numberIndex && b.statId === statId,
      );
      if (!isBound) bindings.push({ paragraphIndex, numberIndex, statId });
    }
  });

  return bindings;
}
