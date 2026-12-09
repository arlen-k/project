/**
 * 不登录也能访问的：客户页面 /kefu 和它用到的几个接口，其余（后台页面、知识库、问答库、记录、留言列表、设置）都要先登录。
 * 按"方法 + 路径"判断：同一路径 /api/service/leads，客户能 POST 留言，但 GET 留言列表要登录。
 * 查询串（比如 ?bot=xxx 选客服）不参与判断。
 *
 * 这个文件不引用任何模块、只用能被 Node 直接去掉的类型写法，tests/access.test.mjs 可以直接 import 它测试。
 */
const PUBLIC: [methods: string[], path: RegExp][] = [
  [["GET", "HEAD"], /^\/kefu\/?$/],
  [["GET", "HEAD"], /^\/login\/?$/],
  [["POST", "DELETE"], /^\/api\/login\/?$/],
  [["GET"], /^\/api\/service\/widget\/?$/],
  [["POST"], /^\/api\/service\/chat\/stream\/?$/],
  [["POST"], /^\/api\/service\/leads\/?$/],
  [["POST"], /^\/api\/service\/logs\/\d+\/feedback\/?$/],
];

/** path 可以带查询串 / 锚点，判断时只看路径部分 */
export function isPublic(method: string, path: string): boolean {
  const pathname = path.split(/[?#]/, 1)[0];
  return PUBLIC.some(([methods, re]) => methods.includes(method.toUpperCase()) && re.test(pathname));
}
