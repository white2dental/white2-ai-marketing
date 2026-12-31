import claude from '../../assets/ai-claude.svg';
import gemini from '../../assets/ai-gemini.svg';
import gpt from '../../assets/ai-gpt.svg';

const LOGO = { gpt, gemini, claude };
export type AiName = keyof typeof LOGO;

/** 각 AI 의 실제 로고. 이름이 항상 옆에 있어 장식으로 처리한다. 로고 파일: @lobehub/icons-static-svg (MIT) */
export function AiLogo({ ai }: { ai: AiName }) {
  return <span className="ai-logo"><img src={LOGO[ai]} alt="" width={24} height={24} /></span>;
}
