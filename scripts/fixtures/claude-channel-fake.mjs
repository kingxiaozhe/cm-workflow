// Fake Claude CLI for the approved-channel preflight. argv[2] is a JSON scenario;
// the remaining argv is exactly what CM passed to `claude`.
import fs from 'node:fs';
import {spawn} from 'node:child_process';
const config=JSON.parse(process.argv[2]);
const args=process.argv.slice(3);
const VERIFY=['mcp__cm_review__read_file','mcp__cm_review__run_check','mcp__cm_review__mutate_check'];
const out=value=>process.stdout.write(JSON.stringify(value)+'\n');
const hang=()=>setInterval(()=>{},1000);
const modelArg=args[args.indexOf('--model')+1];
const init=(extra={})=>out({type:'system',subtype:'init',session_id:'fake-session',model:modelArg,
  tools:['StructuredOutput'],mcp_servers:[],...extra});
const answer=(model=modelArg)=>out({type:'assistant',session_id:'fake-session',
  message:{model,content:[{type:'text',text:'SECRET-ANSWER-TEXT'}]}});
const result=(isError=false)=>out({type:'result',subtype:'success',is_error:isError,session_id:'fake-session',
  num_turns:1,result:'SECRET-ANSWER-TEXT'});
let input='';
process.stdin.setEncoding('utf8');
process.stdin.on('data',chunk=>input+=chunk);
process.stdin.on('end',()=>{
  fs.writeFileSync(config.outFile,JSON.stringify({args,cwd:process.cwd(),inputLength:input.length,
    env:{ANTHROPIC_BASE_URL:process.env.ANTHROPIC_BASE_URL??null,CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR??null,
      CM_SKILL_HINTS:process.env.CM_SKILL_HINTS??null,
      ENABLE_TOOL_SEARCH:process.env.ENABLE_TOOL_SEARCH??null}}));
  switch(config.scenario){
    case 'ok':init();answer();result();process.exit(0);
    case 'ok_verify':init({tools:[...VERIFY,'StructuredOutput'],mcp_servers:[{name:'cm_review',status:'connected'}]});
      answer();result();process.exit(0);
    case 'verify_failed_mcp':init({tools:[...VERIFY,'StructuredOutput'],mcp_servers:[{name:'cm_review',status:'failed'}]});
      answer();result();process.exit(0);
    case 'verify_extra_mcp':init({tools:[...VERIFY,'StructuredOutput'],mcp_servers:[{name:'cm_review',status:'connected'},
      {name:'other',status:'connected'}]});answer();result();process.exit(0);
    case 'api_error':init();answer('<synthetic>');result(true);process.exit(1);
    case 'synthetic_success':init();answer('<synthetic>');result();process.exit(0);
    case 'extra_tool':init({tools:['StructuredOutput','Bash']});hang();break;
    case 'wrong_model':init({model:'some-other-model'});hang();break;
    case 'unrecognized':process.stderr.write('[claude-code:unrecognized_model]{"model":"fixture-model"}\n');
      init();answer('<synthetic>');result(true);process.exit(1);
    case 'multi_init':init();init();hang();break;
    case 'nonzero':init();answer();result();process.exit(3);
    case 'no_init':process.exit(0);
    case 'timeout':{
      const grand=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      fs.writeFileSync(config.outFile+'.grand',String(grand.pid));
      init();hang();break;
    }
    default:process.exit(9);
  }
});
