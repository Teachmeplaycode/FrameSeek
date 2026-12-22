import type { Workbench } from './spec'

// Hand-authored, offline starter exercises use exactly the same renderer as generated sheets.
export const examples: { id: string; label: string; prompt: string; sheet: Workbench }[] = [
  {
    id: 'schedule', label: '调度纠错', prompt: '给我一道先来先服务的排程纠错题，在时间轴上修正冲突，附一道可选追问。',
    sheet: {
      title: '修正进程调度表', layout: 'top',
      task: '单核 CPU 按先来先服务（FCFS）调度，忽略切换开销。修正表中的开始时刻，进程一旦开始便连续运行到结束。',
      blocks: [{
        kind: 'table', label: '进程排程', columns: ['进程', '到达', '耗时', '开始'],
        rows: [['P1', '0', '4', null], ['P2', '1', '3', null], ['P3', '2', '2', null], ['P4', '10', '1', null]],
        interval: { key: '进程', length: '耗时', start: '开始', unit: 'ms', limit: 12, initial: { P1: 0, P2: 3, P3: 7, P4: 10 } },
      }],
      followUp: { kind: 'text', label: '修正后，平均等待时间是多少？', placeholder: '写下计算过程和结果，单位为 ms' },
    },
  },
  {
    id: 'allocation', label: '内存分配', prompt: '给我一道连续内存分配题，修正重叠的分区，再追加一问。',
    sheet: {
      title: '调整连续内存分区', layout: 'top',
      task: '有 16 KiB 连续内存。A、B、C 从地址 0 起依次紧凑排列，D 放在末尾并在它之后保留 1 KiB。请修正表中起址。',
      blocks: [{
        kind: 'table', label: '内存分区', columns: ['分区', '大小', '起址'],
        rows: [['A', '5', null], ['B', '4', null], ['C', '3', null], ['D', '1', null]],
        interval: { key: '分区', length: '大小', start: '起址', unit: 'KiB', limit: 16, initial: { A: 0, B: 4, C: 9, D: 14 } },
      }],
      followUp: { kind: 'text', label: '分配后总共还剩多少空闲内存？', placeholder: '写下计算过程和结果，单位为 KiB' },
    },
  },
  {
    id: 'pom', label: '配置依赖', prompt: '给学生管理系统的 Spring Boot 工程补上 MySQL 运行时驱动，提供 pom.xml 模板。',
    sheet: {
      title: '为学生管理系统接入 MySQL',
      task: '项目已配置 Spring Web 和 JDBC。请在 pom.xml 中声明 MySQL Connector/J 运行时依赖，沿用 Spring Boot 管理的版本，保留原有依赖。',
      layout: 'side',
      blocks: [
        { kind: 'table', label: '项目环境', columns: ['组件', '版本'], rows: [['Spring Boot', '3.3.5'], ['Java', '17'], ['MySQL', '8.0']] },
        { kind: 'files', label: '补全 Maven 配置', files: [{ name: 'pom.xml', editable: true, content: `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>3.3.5</version>
  </parent>
  <groupId>edu.demo</groupId>
  <artifactId>student-management</artifactId>
  <version>1.0.0</version>

  <dependencies>
    <!-- TODO 在这里添加 MySQL 驱动 -->

    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-web</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-jdbc</artifactId>
    </dependency>
  </dependencies>
</project>` }] },
      ],
    },
  },
  {
    id: 'students', label: '学生查询', prompt: 'Spring Boot 学生管理系统，给出学生表和两个 Java 文件，练习按班级查询学生。',
    sheet: {
      title: '按班级查询学生',
      task: '同一个学生管理系统，数据库连接已配置。完成两个文件，让 GET /students?group=CS01 只返回 CS01 的学生，按学号升序。班级不存在时返回空列表。',
      layout: 'side',
      blocks: [
        { kind: 'table', label: '数据表 · student', columns: ['id', 'name', 'class_code'],
          rows: [['104', '许澄', 'CS01'], ['108', '沈川', 'CS02'], ['102', '李青', 'CS01']] },
        { kind: 'files', label: '实现查询接口', files: [
          { name: 'StudentController.java', editable: true, content: `package edu.demo;

import java.util.List;
import org.springframework.web.bind.annotation.*;

@RestController
public class StudentController {
    private final StudentService service;

    public StudentController(StudentService service) {
        this.service = service;
    }

    // TODO 映射请求，调用服务并返回查询结果
}` },
          { name: 'StudentService.java', editable: true, content: `package edu.demo;

import java.util.List;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

@Service
public class StudentService {
    private final JdbcTemplate db;

    public StudentService(JdbcTemplate db) {
        this.db = db;
    }

    public List<Student> byGroup(String group) {
        // TODO 参数化查询并映射为 Student
        return List.of();
    }
}` },
          { name: 'Student.java', editable: false, content: 'package edu.demo;\n\npublic record Student(long id, String name, String classCode) {}' },
        ] },
      ],
    },
  },
  {
    id: 'tree', label: '二叉搜索树', prompt: '从空树出发，把 8、3、10、1、6、14、4 逐个插入二叉搜索树，让我动手摆放每一个节点。',
    sheet: {
      title: '构造二叉搜索树',
      task: '将 8、3、10、1、6、14、4 依次插入空树。根节点已放好，点击空位安放下一个数。完成后检查每一步的位置。',
      layout: 'top', blocks: [{ kind: 'tree', label: '节点插入', values: [8, 3, 10, 1, 6, 14, 4] }],
    },
  },
  {
    id: 'function', label: '算法函数', prompt: '出一道数组算法题，用 Python 求第一个只出现一次的数字。给函数签名和输入输出示例，只交函数。',
    sheet: {
      title: '找出第一个只出现一次的数',
      task: '实现 first_unique，返回数组中从左往右第一个只出现一次的整数。若不存在，返回 None。数组最多包含 100,000 个整数，只需补全函数。',
      layout: 'side', blocks: [
        { kind: 'table', label: '输入与返回值', columns: ['nums', '返回值'],
          rows: [['[4, 3, 4, 5]', '3'], ['[2, 2]', 'None'], ['[-1, 8, 8]', '-1'], ['[]', 'None']] },
        { kind: 'files', label: '补全 Python 函数', files: [{ name: 'solution.py', editable: true,
          content: 'def first_unique(nums: list[int]) -> int | None:\n    # TODO 在这里实现\n    pass\n' }] },
      ],
    },
  },
  {
    id: 'linux', label: 'Linux 日志', prompt: '准备一段有重复记录的 Linux 日志，让我用管道筛选 ERROR 行，排序去重并写入文件。',
    sheet: {
      title: '从日志中提取错误记录',
      task: '查看 app.log，将所有包含 ERROR 的行按字典序排序，去除重复行后写入 errors.txt。最后用一条命令检查结果文件有多少行。',
      layout: 'side',
      blocks: [{ kind: 'terminal', label: '日志处理', files: [{ name: 'app.log', editable: false,
        content: 'INFO server started\nERROR timeout\nWARN retry\nERROR connection lost\nINFO retry succeeded\nERROR timeout\nERROR disk full\n' }] }],
    },
  },
  {
    id: 'fcfs', label: '进程调度', prompt: '练习先来先服务调度，给出进程的到达和运行时间，让我填写开始、等待和周转时间，再计算平均等待时间。',
    sheet: {
      title: '计算先来先服务调度时间',
      task: '单核 CPU 采用非抢占式 FCFS 调度，忽略上下文切换开销。填写表中空格，再写出平均等待时间的计算过程。时间单位为 ms。',
      layout: 'top', blocks: [
        { kind: 'table', label: '进程调度表', columns: ['进程', '到达', '运行', '开始', '等待', '周转'],
          rows: [['P1', '0', '4', null, null, null], ['P2', '1', '3', null, null, null],
            ['P3', '2', '2', null, null, null], ['P4', '10', '1', null, null, null]] },
        { kind: 'text', label: '平均等待时间', placeholder: '列出计算式，写出结果和单位' },
      ],
    },
  },
]
