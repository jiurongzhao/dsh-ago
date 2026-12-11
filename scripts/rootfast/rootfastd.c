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


static void tune_env(const char *rootfs, int uid){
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
    char p[4096];
    snprintf(p,sizeof p,"%s/proc",rootfs); mount("proc",p,"proc",0,NULL);
    snprintf(p,sizeof p,"%s/sys",rootfs);  mount("sysfs",p,"sysfs",0,NULL);
    snprintf(p,sizeof p,"%s/dev",rootfs);  mount("/dev",p,"",MS_BIND,NULL);
    signal(SIGPIPE,SIG_IGN);
    tune_env(rootfs,uid);
    if(start_shell(rootfs,uid)<0){ perror("shell"); return 1; }
    cgroup_attach(getpid()); cgroup_attach(sh_pid);
    int s=socket(AF_UNIX,SOCK_STREAM,0); if(s<0){perror("socket");return 1;}
    struct sockaddr_un a={0}; a.sun_family=AF_UNIX; strncpy(a.sun_path,sock,sizeof(a.sun_path)-1);
    unlink(sock);
    if(bind(s,(struct sockaddr*)&a,sizeof a)<0){perror("bind");return 1;}
    chmod(sock,0666); listen(s,64);
    for(;;){
        int c=accept(s,NULL,NULL); if(c<0) continue;
        uint32_t len=0;
        if(rd(c,&len,4)<0 || len>65535){ close(c); continue; }
        char *cmd=malloc(len+1);
        if(!cmd || rd(c,cmd,len)<0){ close(c); continue; } cmd[len]=0;
        char *out=NULL; size_t outn=0; int st=127;
        if(run_session(rootfs,uid,cmd,&out,&outn,&st)==0){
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
