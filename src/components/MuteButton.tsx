type ToggleButtonProps = {
    label: string,
    active: boolean,
    // CSS class for the lit state, e.g. "toggledRed"
    activeClass: string,
    side: 'left' | 'right',
    onClick: () => void,
}

function ToggleButton(props: ToggleButtonProps) {
    return (
        <div style={{width: '50%', float: props.side, display: 'flex', alignItems: 'center', flexDirection: 'column', fontSize: '12px'}}>
            <button
                className={props.active ? props.activeClass : ""}
                onClick={props.onClick}
                aria-pressed={props.active}
                aria-label={props.label}
                style={{width: '30px', height: '30px'}}
            >
            </button>
            {props.label}
        </div>
    )
}

export function MuteButton(props: { muted: boolean, onClick: () => void }) {
    return <ToggleButton label="MUTE" active={props.muted} activeClass="toggledRed" side="right" onClick={props.onClick} />;
}

export function SoloButton(props: { soloed: boolean, onClick: () => void }) {
    return <ToggleButton label="SOLO" active={props.soloed} activeClass="toggledYellow" side="left" onClick={props.onClick} />;
}
