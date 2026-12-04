// External report 2026-12 item 6: in a managed environment the organisation can pin the API endpoint
// or forbid ANTHROPIC_BASE_URL, so the CLI starts but no message request reaches the loopback probe and
// the preflight can never pass. The probe is the only evidence that review runs with tools disabled, so
// it stays a block; this only explains that observed signature and the exits. No dependencies: hosts
// import it without loading the probe module. Facts come only from the receipt; anything it cannot
// judge (old receipts, odd shapes, other known failures) gets no explanation rather than a wrong one.
const CODES_WITH_OWN_CAUSE=new Set(['spawn_failed','reviewer_model_not_found']);
export function claudeProbeDiagnosis(config,{flow='review'}={}){
  const preflight=config?.preflight;
  if(preflight===null||typeof preflight!=='object'||!Array.isArray(preflight.request_checks))return null;
  if(preflight.provider!=='claude'||preflight.passed!==false||preflight.cli_started!==true||preflight.message_requests!==0)return null;
  if(CODES_WITH_OWN_CAUSE.has(preflight.process_code)||preflight.request_checks.some(check=>check?.model_recognized===false))return null;
  const exit=Number.isInteger(preflight.exit_code)?`，本次退出码 ${preflight.exit_code}`:'';
  const exits=flow==='fix'
    ?'出路：cm-fix 的隔离审查只支持 Claude，不能改由 Codex；在不受托管设置限制的机器上，对同一代码根和同一份运行配置做预检和审查（预检回执绑定代码根、模型和审查配置）。'
    :'出路：在不受托管设置限制的机器上，对同一代码根做预检和审查（预检回执绑定代码根、模型和审查选项）；或新建运行时按项目的角色声明改由 Codex 审查（用 cm-runtime 查看或切换谁写谁审）。';
  return 'Claude 命令行已启动，但工具预检没有收到用于核对工具的消息请求。预检要把 ANTHROPIC_BASE_URL 指向本机探测地址，才能核对审查时只开放了允许的工具；'
    +'如果组织的托管设置固定了接口地址或不许改这个变量，消息请求就到不了这里，预检会一直失败。'
    +'CM 没有别的办法确认 Claude 审查时工具已被关掉，所以照旧拦住，也不提供跳过开关。'
    +exits+`其他原因（例如命令行在发出请求前出错${exit}）也会出现同样的结果。`;
}
