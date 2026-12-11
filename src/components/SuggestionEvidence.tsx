import type { SuggestionEvidence } from '../../backend/src/api/types';
import { evidenceWords, tracksHint } from '../suggestions/suggestions';
import './Suggestions.css';

// What is known about a region besides which song it sounds like, in words:
// the reasons to doubt it is a take first ("mostly no drums", "one
// instrument"), then the measurements.
export function Evidence({ evidence }: { evidence: SuggestionEvidence }) {
    const { warnings, details } = evidenceWords(evidence);
    return (
        <span className="evidence" title={tracksHint(evidence) ?? undefined}>
            {warnings.map(w => <b key={w} className="evidenceWarning">{w}</b>)}
            <span className="evidenceDetails">
                {details.length > 0 ? details.join(' · ') : 'nothing measured about who is playing'}
            </span>
        </span>
    );
}
