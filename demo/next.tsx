import type { AnchorHTMLAttributes } from 'react';
export class NextRequest extends Request {}
export class NextResponse extends Response {
  static json(value:unknown,init?:ResponseInit) {return Response.json(value,init);}
}
export default function Link(props:AnchorHTMLAttributes<HTMLAnchorElement>) {return <a {...props}/>;}
