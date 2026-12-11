import { useEffect, useRef } from 'react';
import { computeScrollProgress } from '../scroll-progress.ts';

// 모든 페이지 공통 상단 스크롤 인디케이터.
// 트랙은 항상 렌더링되고(fixed 오버레이) 레이아웃 공간을 차지하지 않으므로,
// 페이지마다 스크롤바 유무가 달라도 콘텐츠 위치가 움직이지 않는다.
export function ScrollProgress() {
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let raf = 0;
    const update = () => {
      raf = 0;
      const el = document.documentElement;
      const progress = computeScrollProgress(window.scrollY, el.scrollHeight, el.clientHeight);
      if (barRef.current) {
        barRef.current.style.transform = `scaleX(${progress})`;
      }
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <div className="scroll-progress" aria-hidden="true">
      <div ref={barRef} className="scroll-progress-bar" />
    </div>
  );
}
