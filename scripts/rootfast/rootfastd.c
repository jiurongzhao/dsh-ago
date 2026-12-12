/* DSH AGO rootfastd：root 常驻、有状态 shell 服务（无隔离，用户确认）。
 * 用法:
 *   rootfastd daemon <rootfs> <sock> <uid>
 *   rootfastd client <sock> <command>
 *   以 bash/sh 为 argv[0] 时：shim 模式（优先 socket，其次 proot，最后 /system/bin/sh）
 */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <sys/mount.h>
#include <sys/stat.h>

static int rd(int fd, void *b, size_t n){ size_t o=0; while(o<n){ ssize_t r=read(fd,(char*)b+o,n-o); if(r<=0) return -1; o+=r;} return 0; }
static int wr(int fd, const void *b, size_t n){ size_t o=0; while(o<n){ ssize_t r=write(fd,(const char*)b+o,n-o); if(r<=0) return -1; o+=r;} return 0; }

static int sh_in=-1, sh_out=-1; static pid_t sh_pid=-1;

static void close_shell(void){
    if(sh_in>=0){ close(sh_in); sh_in=-1; }
    if(sh_out>=0){ close(sh_out); sh_out=-1; }
    if(sh_pid>0){ kill(sh_pid,SIGKILL); waitpid(sh_pid,NULL,WNOHANG); sh_pid=-1; }
}
static int shell_alive(void){ return sh_pid>0 && kill(sh_pid,0)==0; }

static int start_shell(const char *rootfs, int uid){
    int pi[2], po[2];
    if(pipe(pi)<0||pipe(po)<0) return -1;
    pid_t pid=fork();
    if(pid==0){
        close(pi[1]); close(po[0]);
        dup2(pi[0],0); dup2(po[1],1); dup2(po[1],2);
        for(int fd=3; fd<256; fd++) close(fd);
        if(chroot(rootfs)<0) _exit(126);
        chdir("/");
        const char *drop[] = {"CORTEX_IDS","CORTEX_ROOT","CORTEX_BECOME","LD_LIBRARY_PATH","SSL_CERT_FILE","SSL_CERT_DIR","NODE_EXTRA_CA_CERTS","REQUESTS_CA_BUNDLE","CURL_CA_BUNDLE","GODEBUG","LOCPATH","GCONV_PATH","ENV",NULL};
        for (int i=0; drop[i]; i++) unsetenv(drop[i]);
        setenv("PATH","/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",1);
        setenv("HOME","/root",1);
        setenv("LD_PRELOAD","/usr/lib/libjemalloc.so.2",1);
        setenv("TMPDIR","/tmp",1);
        setenv("LANG","C.UTF-8",1);
        setenv("LC_ALL","C.UTF-8",1);
        setenv("NODE_COMPILE_CACHE","/var/cache/node",1);
        setenv("npm_config_cache","/var/cache/npm",1);
        if(setgid(uid)<0||setuid(uid)<0) _exit(126);
        execl("/bin/sh","sh","-s",(char*)NULL);
        _exit(127);
    }
    close(pi[0]); close(po[1]);
    sh_in=pi[1]; sh_out=po[0]; sh_pid=pid;
    return 0;
}

/* 执行一条命令：写入持久 shell，读输出直到 marker；返回输出+状态 */
static int run_session(const char *rootfs, int uid, const char *cmd, char **outp, size_t *outn, int *status){
    if(!shell_alive()){ close_shell(); if(start_shell(rootfs,uid)<0) return -1; }
    if(wr(sh_in,cmd,strlen(cmd))<0) { close_shell(); return -1; }
    {
        const char *fmt = "\nprintf '\\000DSHAGO%03d' \"$?\"\n";
        if(wr(sh_in,fmt,strlen(fmt))<0){ close_shell(); return -1; }
    }
    size_t cap=65536, n=0; char *buf=malloc(cap);
    for(;;){
        char tmp[8192]; ssize_t r=read(sh_out,tmp,sizeof tmp);
        if(r<=0){ close_shell(); start_shell(rootfs,uid); *outp=buf; *outn=n; *status=127; return 0; }
        if(n+(size_t)r>cap){ cap*=2; buf=realloc(buf,cap); }
        memcpy(buf+n,tmp,r); n+=(size_t)r;
        size_t from = (n>(size_t)r+10)? n-(size_t)r-10 : 0;
        for(size_t i=from; i+10<=n; i++){
            if(buf[i]==0 && memcmp(buf+i+1,"DSHAGO",6)==0
               && buf[i+7]>='0'&&buf[i+7]<='9' && buf[i+8]>='0'&&buf[i+8]<='9' && buf[i+9]>='0'&&buf[i+9]<='9'){
                *status=(buf[i+7]-'0')*100+(buf[i+8]-'0')*10+(buf[i+9]-'0');
                *outp=buf; *outn=i; return 0;
            }
        }
    }
}



/* 项目专用 Alpine 调优：overlay 可写层 + workspace/apk 缓存绑定 + 环境变量 */
static void mkdir_p(const char *path){
    char tmp[4096]; snprintf(tmp,sizeof tmp,"%s",path);
    for(char *p=tmp+1; *p; p++) if(*p=='/'){ *p=0; mkdir(tmp,0777); *p='/'; }
    mkdir(tmp,0777);
}
static int setup_root(const char *rootfs, const char *filesdir, char *out, size_t outn){
    char ov[4096], upper[4096], work[4096], merged[4096];
    snprintf(ov,sizeof ov,"%s/../overlay",rootfs);
    snprintf(upper,sizeof upper,"%s/upper",ov);
    snprintf(work,sizeof work,"%s/work",ov);
    snprintf(merged,sizeof merged,"%s/../merged",rootfs);
    mkdir_p(upper); mkdir_p(work); mkdir_p(merged);
    char opts[9000];
    snprintf(opts,sizeof opts,"lowerdir=%s,upperdir=%s,workdir=%s",rootfs,upper,work);
    if(mount("overlay",merged,"overlay",MS_NOATIME,opts)==0){
        snprintf(out,outn,"%s",merged);
    } else {
        return -1;
    }
    return 0;
}
static void bind_paths(const char *root, const char *filesdir){
    char p[4096];
    /* workspace：files/workspace <-> /workspace */
    snprintf(p,sizeof p,"%s/workspace",filesdir); mkdir_p(p);
    char dst[4096]; snprintf(dst,sizeof dst,"%s/workspace",root); mkdir_p(dst);
    mount(p,dst,"",MS_BIND,NULL);
    /* apk 缓存持久化 */
    snprintf(p,sizeof p,"%s/apk-cache",filesdir); mkdir_p(p);
    snprintf(dst,sizeof dst,"%s/var/cache/apk",root); mkdir_p(dst);
    mount(p,dst,"",MS_BIND,NULL);
}

static void tune_env(const char *rootfs, const char *filesdir, int uid){
    char exe[4096]; ssize_t n=readlink("/proc/self/exe",exe,sizeof exe-1);
    if(n<=0) return; exe[n]=0; char *sl=strrchr(exe,'/'); if(!sl) return; *sl=0;
    char script[4096]; snprintf(script,sizeof script,"%s/tune.sh",exe);
    if(access(script,X_OK)!=0) return;
    char self[32]; snprintf(self,sizeof self,"%d",getpid());
    pid_t p=fork();
    if(p==0){ execl("/system/bin/sh","sh",script,rootfs,self,"10104",(char*)NULL); _exit(0); }
    waitpid(p,NULL,0);
}
static void cgroup_attach(int pid){
    const char *groups[]={"memory","cpu","blkio","pids",NULL};
    for(int i=0;groups[i];i++){
        char path[256]; snprintf(path,sizeof path,"/sys/fs/cgroup/%s/dshago/tasks",groups[i]);
        int fd=open(path,O_WRONLY|O_CLOEXEC);
        if(fd<0) continue;
        char b[32]; int n=snprintf(b,sizeof b,"%d",pid);
        if(write(fd,b,n)<0) {}
        close(fd);
    }
}

static int daemon_main(const char *rootfs, const char *sock, int uid){
    char filesdir[4096]; snprintf(filesdir,sizeof filesdir,"%s/..",rootfs);
    char root[4096];
    int overlaid = (setup_root(rootfs, filesdir, root, sizeof root) == 0);
    if(!overlaid) snprintf(root,sizeof root,"%s",rootfs);
    bind_paths(root,filesdir);
    char p[4096];
    snprintf(p,sizeof p,"%s/proc",root); mount("proc",p,"proc",MS_NOATIME,NULL);
    snprintf(p,sizeof p,"%s/sys",root);  mount("sysfs",p,"sysfs",MS_NOATIME,NULL);
    snprintf(p,sizeof p,"%s/dev",root);  mount("/dev",p,"",MS_BIND|MS_NOATIME,NULL);
    fprintf(stderr,"[rootfastd] root=%s overlay=%d\n",root,overlaid);
    signal(SIGPIPE,SIG_IGN);
    /* DNS：Alpine 内 apk/git 需要 resolv.conf（Android 无 /etc/resolv.conf） */
    {
        char rc[4096]; snprintf(rc,sizeof rc,"%s/etc/resolv.conf",root);
        if(access(rc,F_OK)!=0){
            int fd=open(rc,O_WRONLY|O_CREAT|O_TRUNC,0644);
            if(fd>=0){ const char *dns="nameserver 223.5.5.5\nnameserver 119.29.29.29\n"; if(write(fd,dns,strlen(dns))<0){} close(fd); }
        }
    }
    tune_env(root,filesdir,uid);
    const char *use = overlaid ? root : rootfs;
    if(start_shell(use,uid)<0){ perror("shell"); return 1; }
    cgroup_attach(getpid()); cgroup_attach(sh_pid);
    int s=socket(AF_UNIX,SOCK_STREAM,0); if(s<0){perror("socket");return 1;}
    struct sockaddr_un a={0}; a.sun_family=AF_UNIX; strncpy(a.sun_path,sock,sizeof(a.sun_path)-1);
    unlink(sock);
    if(bind(s,(struct sockaddr*)&a,sizeof a)<0){perror("bind");return 1;}
    /* 只允许属主（App uid）连接：原先 0666 让同机任意 App 连上即拿到 root shell。
       socket 由 root 创建，必须先 chown 给 App uid，否则 0600 会把 App 自己也挡在外面。 */
    if(chown(sock,(uid_t)uid,(gid_t)-1)<0){ perror("chown sock"); }
    chmod(sock,0600); listen(s,64);
    /* 自守护：脱离调用者会话，避免被 Magisk su / 服务脚本清理 */
    if(fork()>0) _exit(0);
    setsid();
    for(;;){
        int c=accept(s,NULL,NULL); if(c<0) continue;
        {
            struct ucred cred; socklen_t cl=sizeof cred;
            if(getsockopt(c,SOL_SOCKET,SO_PEERCRED,&cred,&cl)<0 ||
               !(cred.uid==0 || (int)cred.uid==(int)uid)){
                close(c); continue;
            }
        }
        uint32_t len=0;
        if(rd(c,&len,4)<0 || len>65535){ close(c); continue; }
        char *cmd=malloc(len+1);
        if(!cmd || rd(c,cmd,len)<0){ close(c); continue; } cmd[len]=0;
        char *out=NULL; size_t outn=0; int st=127;
        if(run_session(use,uid,cmd,&out,&outn,&st)==0){
            if(outn>0) wr(c,out,outn);
            char m[12]; m[0]=0; memcpy(m+1,"DSHAGO",6);
            snprintf(m+7,sizeof m-7,"%03d",st); wr(c,m,10);
        } else {
            const char *msg="rootfastd: session failed\n";
            wr(c,msg,strlen(msg));
            char m[12]; m[0]=0; memcpy(m+1,"DSHAGO",6); memcpy(m+7,"127",3); wr(c,m,10);
        }
        close(c); free(cmd); free(out);
    }
}

/* ---------- client ---------- */
static int client_run(const char *sockpath, const char *cmd){
    int s=socket(AF_UNIX,SOCK_STREAM,0); struct sockaddr_un a={0}; a.sun_family=AF_UNIX;
    strncpy(a.sun_path,sockpath,sizeof(a.sun_path)-1);
    if(connect(s,(struct sockaddr*)&a,sizeof a)<0) return 125;
    uint32_t len=strlen(cmd); wr(s,&len,4); wr(s,cmd,len);
    char buf[8192]; ssize_t r;
    char *out=malloc(1<<20); size_t outn=0;
    while((r=read(s,buf,sizeof buf))>0){
        if(outn+(size_t)r > (1<<20)) { if(outn>10) wr(1,out,outn-10); outn=0; }
        memcpy(out+outn,buf,r); outn+=(size_t)r;
    }
    int st=1; size_t keep=outn;
    if(outn>=10 && out[outn-10]=='\0' && memcmp(out+outn-9,"DSHAGO",6)==0){
        st=(out[outn-3]-'0')*100+(out[outn-2]-'0')*10+(out[outn-1]-'0');
        keep=outn-10;
    }
    if(keep>0) wr(1,out,keep);
    return (st>=0 && st<=255)?st:1;
}

static int shim_main(int argc, char **argv){
    char exe[4096]; ssize_t n=readlink("/proc/self/exe",exe,sizeof exe-1);
    if(n<=0) return 127; exe[n]=0;
    char *slash=strrchr(exe,'/'); if(!slash) return 127; *slash=0;
    const char *lm=exe;
    char sock[4096]; snprintf(sock,sizeof sock,"%s/run/rootfastd.sock",lm);
    int have_c = argc>=3 && strcmp(argv[1],"-c")==0;
    struct stat st;
    if(have_c && stat(sock,&st)==0 && S_ISSOCK(st.st_mode)){
        int rc=client_run(sock,argv[2]);
        if(rc!=125) return rc;
    }
    /* socket 不存在：有 .rootfast 标记且 su 可用时，按需拉起 daemon（自身守护） */
    if(have_c && stat(sock,&st)!=0){
        char marker[4096]; snprintf(marker,sizeof marker,"%s/.rootfast",lm);
        if(access(marker,F_OK)==0 && access("/system/bin/su",X_OK)==0){
            char cmd[8192];
            snprintf(cmd,sizeof cmd,"%s/rootfastd daemon %s/rootfs %s 10104 >/dev/null 2>&1",lm,lm,sock);
            pid_t p=fork();
            if(p==0){ execl("/system/bin/su","su","-c",cmd,(char*)NULL); _exit(0); }
            waitpid(p,NULL,0);
            for(int i=0;i<20;i++){ if(stat(sock,&st)==0) break; usleep(100000); }
            if(stat(sock,&st)==0 && S_ISSOCK(st.st_mode)){
                int rc=client_run(sock,argv[2]);
                if(rc!=125) return rc;
            }
        }
    }
    char pp[4096]; snprintf(pp,sizeof pp,"%s/proot",lm);
    char ready[4096]; snprintf(ready,sizeof ready,"%s/.ready",lm);
    if(access(pp,X_OK)==0 && access(ready,F_OK)==0){
        char libpath[9000]; snprintf(libpath,sizeof libpath,"%s/lib:%s",lm,lm);
        setenv("LD_LIBRARY_PATH",libpath,1);
        char loader[4096]; snprintf(loader,sizeof loader,"%s/libexec/proot/loader",lm);
        setenv("PROOT_LOADER",loader,1);
        char tmp[4096]; snprintf(tmp,sizeof tmp,"%s/tmp",lm);
        setenv("TMPDIR",tmp,1); setenv("PROOT_TMP_DIR",tmp,1);
        setenv("PATH","/bin:/usr/bin",1);
        char rootfs[4096]; snprintf(rootfs,sizeof rootfs,"%s/rootfs",lm);
        char files[4096]; snprintf(files,sizeof files,"%s/..",lm);
        if(have_c)
            execl(pp,"proot","-r",rootfs,"-w","/","-b","/dev","-b","/proc","-b","/sys","-b","/sdcard","-b","/storage","-b",files,"/bin/busybox","sh","-c",argv[2],(char*)NULL);
        else
            execv(pp,argv);
        return 127;
    }
    execv("/system/bin/sh",argv);
    return 127;
}

int main(int argc, char **argv){
    const char *base = strrchr(argv[0],'/'); base = base?base+1:argv[0];
    if(strcmp(base,"bash")==0 || strcmp(base,"sh")==0 || strncmp(argv[0],"bash",4)==0) return shim_main(argc,argv);
    if(argc>=5 && strcmp(argv[1],"daemon")==0) return daemon_main(argv[2],argv[3],atoi(argv[4]));
    if(argc>=4 && strcmp(argv[1],"client")==0){
        size_t n=0; for(int i=3;i<argc;i++) n+=strlen(argv[i])+1;
        char *cmd=malloc(n+2); cmd[0]=0;
        for(int i=3;i<argc;i++){ strcat(cmd,argv[i]); if(i+1<argc) strcat(cmd," "); }
        return client_run(argv[2],cmd);
    }
    fprintf(stderr,"usage: rootfastd daemon <rootfs> <sock> <uid> | client <sock> <cmd> | shim via bash symlink\n");
    return 2;
}
