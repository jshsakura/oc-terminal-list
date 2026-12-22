/**
 * 탭 위에 얹는 파일 편집기 자리. 탭 바깥에 하나만 둔다.
 *
 * 편집기를 탭 안에 두면 활성 탭이 바뀔 때마다 언마운트되고, 그 안의 <audio>/<video> 가
 * 같이 사라진다. 음악을 틀어 두고 새 터미널을 열면 음악이 끊기던 원인이 이것이었다.
 * 그래서 편집기는 여기서 계속 살아 있고, 보이지 않을 때는 숨기기만 한다.
 * 탭 안에는 같은 높이의 빈 자리(EDITOR_MIN_HEIGHT_PX 포함)를 남겨 터미널 배치를 그대로 둔다.
 */
export const EDITOR_MIN_HEIGHT_PX = 150;
const SHOWN_Z_INDEX = 10;

const FileEditorDock = ({ isShown, height, children }) => (
  <div
    {...(!isShown ? { inert: '' } : {})}
    aria-hidden={!isShown}
    style={{
      position: 'absolute', top: 0, left: 0, right: 0,
      height: `${height}px`, minHeight: `${EDITOR_MIN_HEIGHT_PX}px`,
      zIndex: isShown ? SHOWN_Z_INDEX : 0,
      visibility: isShown ? 'visible' : 'hidden',
      pointerEvents: isShown ? 'auto' : 'none',
    }}
  >
    {children}
  </div>
);

export default FileEditorDock;
