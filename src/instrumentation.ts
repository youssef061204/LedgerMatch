import type { Instrumentation } from 'next';
export const onRequestError:Instrumentation.onRequestError=(error,request,context)=>{
  const {message,stack,digest}=error as Error&{digest?:string};
  console.error(JSON.stringify({time:new Date().toISOString(),level:'error',event:'render_error',message,stack,digest,method:request.method,path:request.path.split('?')[0],route:context.routePath}));
};
