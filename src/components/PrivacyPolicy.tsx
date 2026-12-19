import { PRIVACY_CONTACT_EMAIL, PRIVACY_EFFECTIVE_DATE } from '../privacy.ts';

// 개인정보 처리방침 (정적 페이지). 시행일은 고정값이라 서버 렌더링과 하이드레이션 결과가 같다.

// 알림 안내·설치 안내 모달용 고지 문구: 구독 정보를 저장하기 전에 처리방침 링크를 보여준다.
export function PushPrivacyNote() {
  return (
    <p className="push-guide-note">
      알림을 켜면 <a href="/privacy">개인정보 처리방침</a>에 따라 푸시 구독 정보를 저장·이용해요.
    </p>
  );
}

export function PrivacyPolicy() {
  return (
    <article className="privacy-page" aria-labelledby="privacy-title">
      <p className="privacy-updated">시행일 {PRIVACY_EFFECTIVE_DATE}</p>
      <h1 id="privacy-title" className="privacy-title">
        개인정보 처리방침
      </h1>
      <p className="privacy-lead">
        '일요일 요정'은 썬데이 메이플 이벤트 웹 푸시 알림을 보내기 위해 꼭 필요한 정보만 저장합니다.
        회원 가입이나 로그인이 없고, 이름·이메일·연락처 같은 정보는 수집하지 않습니다.
      </p>

      <section className="privacy-section">
        <h2>1. 수집 목적</h2>
        <p>
          매주 발표되는 썬데이 메이플 이벤트 공지가 올라오면 브라우저와 홈 화면 앱으로 웹 푸시
          알림을 보내기 위해서만 사용합니다.
        </p>
      </section>

      <section className="privacy-section">
        <h2>2. 수집 항목</h2>
        <p>알림 받기를 눌러 알림을 켤 때만 아래 두 항목을 저장합니다.</p>
        <ul>
          <li>브라우저 푸시 구독 엔드포인트: 푸시 서비스가 발급하는 알림 수신 주소</li>
          <li>
            알림 암호화 키(<code>p256dh</code>, <code>auth</code>): 알림 내용을 사용자 기기에서만 열어볼 수
            있도록 암호화하는 값
          </li>
        </ul>
        <p>
          이 두 가지 외의 개인정보와 기기 식별자는 수집하지 않습니다. 테마 설정은 사용자 브라우저에만
          저장되고 서버로 전송되지 않습니다.
        </p>
        <p>
          웹 페이지와 알림 서비스를 중개하는 Cloudflare는 요청 처리를 위해 IP 주소 같은 접속 정보를 처리할 수
          있으며, 이는 서비스 운영과 보안 목적으로만 쓰입니다.
        </p>
      </section>

      <section className="privacy-section">
        <h2>3. 보관 기간</h2>
        <p>
          화면에서 알림을 끄면 즉시 삭제합니다. 브라우저에서 구독이 만료된 경우에는 다음 알림 발송 때
          확인해 삭제합니다.
        </p>
        <p>
          알림을 끄지 않은 경우에도 마지막으로 알림을 켜거나 갱신한 시점부터 최대 365일이 지나면 자동으로
          삭제합니다.
        </p>
      </section>

      <section className="privacy-section">
        <h2>4. 알림 거부 권리와 불이익</h2>
        <p>알림 받기는 선택 사항이며 거부하셔도 불이익이 없습니다.</p>
        <p>
          알림을 받지 않아도 이벤트 일정과 공지 내용은 웹 페이지에서 그대로 볼 수 있습니다. 거부 시에는
          새 이벤트 안내 알림만 받지 못합니다.
        </p>
        <p>
          알림은 언제든지 끌 수 있습니다. 화면 위쪽 종 아이콘에서 '알림 끄기'를 누르거나 브라우저·기기의
          알림 설정에서 꺼 주세요.
        </p>
      </section>

      <section className="privacy-section">
        <h2>5. 처리 위탁</h2>
        <p>알림 서비스 제공을 위해 아래처럼 업무를 위탁하고 있으며, 필요한 범위에서만 이용합니다.</p>
        <ul>
          <li>Cloudflare Workers KV: 푸시 구독 정보의 저장과 알림 발송 처리</li>
          <li>
            사용자 브라우저의 푸시 서비스(Google FCM, Apple APNs, Mozilla Push, Microsoft WNS 등): 기기로의
            알림 전달
          </li>
        </ul>
      </section>

      <section className="privacy-section">
        <h2>6. 문의처</h2>
        <p>
          저장된 구독 정보의 열람이나 삭제를 요청하려면{' '}
          <a href={`mailto:${PRIVACY_CONTACT_EMAIL}`}>{PRIVACY_CONTACT_EMAIL}</a>로 문의해 주세요.
        </p>
      </section>
    </article>
  );
}
