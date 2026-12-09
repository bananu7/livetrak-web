// The bar heights are set directly by AudioSystem's meter loop, which finds them by id:
// meter-<name> for mono, meter-<name>-L / meter-<name>-R for stereo.
export function Meter(props: {name: string, stereo?: boolean}) {
    const ids = props.stereo
        ? [`meter-${props.name}-L`, `meter-${props.name}-R`]
        : [`meter-${props.name}`];
    return (<div className="meterWrapper">
        {ids.map(id => <div key={id} id={id} className="meterBar"></div>)}
    </div>);
}
