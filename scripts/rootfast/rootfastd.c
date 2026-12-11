/* rootfast 常驻执行器：root 启动一次，App 通过 unix socket 发命令，避免每次 su。
 * daemon <rootfs> <sock> <uid> ; client <sock> <command...>
 */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <stdint.h>

static int rd(int fd, void *b, size_t n){ size_t o=0; while(o<n){ ssize_t r=read(fd,(char*)b+o,n-o); if(r<=0) return -1; o+=r;} return 0; }
static int wr(int fd, const void *b, size_t n){ size_t o=0; while(o<n){ ssize_t r=write(fd,(const char*)b+o,n-o); if(r<=0) return -1; o+=r;} return 0; }

static int daemon_main(const char *rootfs, const char *sock, int uid){
    char p[4096];
    snprintf(p,sizeof p,"%s/proc",rootfs); mount("proc",p,"proc",0,NULL);
    snprintf(p,sizeof p,"%s/sys",rootfs);  mount("sysfs",p,"sysfs",0,NULL);
    snprintf(p,sizeof p,"%s/dev",rootfs);  mount("/dev",p,"",MS_BIND,NULL);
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
        pid_t pid=fork();
        if(pid==0){
            close(s);
            dup2(c,0); dup2(c,1); dup2(c,2);
            if(chroot(rootfs)<0){ dprintf(2,"rootfastd: chroot: %s\n",strerror(errno)); _exit(126);}
            if(setgid(uid)<0||setuid(uid)<0){ dprintf(2,"rootfastd: setuid: %s\n",strerror(errno)); _exit(126);}
            chdir("/");
            const char *drop[] = {"CORTEX_IDS","CORTEX_ROOT","CORTEX_BECOME","LD_LIBRARY_PATH","SSL_CERT_FILE","SSL_CERT_DIR","NODE_EXTRA_CA_CERTS","REQUESTS_CA_BUNDLE","CURL_CA_BUNDLE","GODEBUG","LOCPATH","GCONV_PATH","ENV",NULL};
            for (int i=0; drop[i]; i++) unsetenv(drop[i]);
            setenv("PATH","/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",1);
            setenv("HOME","/root",1);
            setenv("LD_PRELOAD","/usr/lib/libjemalloc.so.2",1);
            execl("/bin/sh","sh","-c",cmd,(char*)NULL);
            dprintf(2,"rootfastd: exec: %s\n",strerror(errno)); _exit(127);
        }
        int st=0; waitpid(pid,&st,0);
        int code=WIFEXITED(st)?WEXITSTATUS(st):128+WTERMSIG(st);
        /* 子进程已经退出；但 stdout 已由子进程写进 c，父进程再发 4 字节状态 */
        int32_t c32=code; wr(c,&c32,4); close(c); free(cmd);
    }
}
int main(int argc,char**argv){
    if(argc>=5 && strcmp(argv[1],"daemon")==0) return daemon_main(argv[2],argv[3],atoi(argv[4]));
    if(argc>=4 && strcmp(argv[1],"client")==0){
        size_t n=0; for(int i=3;i<argc;i++) n+=strlen(argv[i])+1;
        char *cmd=malloc(n+2); cmd[0]=0;
        for(int i=3;i<argc;i++){ strcat(cmd,argv[i]); if(i+1<argc) strcat(cmd," "); }
        int s=socket(AF_UNIX,SOCK_STREAM,0); struct sockaddr_un a={0}; a.sun_family=AF_UNIX;
        strncpy(a.sun_path,argv[2],sizeof(a.sun_path)-1);
        if(connect(s,(struct sockaddr*)&a,sizeof a)<0){perror("connect");return 125;}
        uint32_t len=strlen(cmd); wr(s,&len,4); wr(s,cmd,len);
        char buf[8192]; ssize_t r; int32_t st=-1;
        char *out=malloc(1<<20); size_t outn=0;
        while((r=read(s,buf,sizeof buf))>0){
            if(outn+(size_t)r > (1<<20)) { if(outn>4) write(1,out,outn-4); outn=0; }
            memcpy(out+outn,buf,r); outn+=(size_t)r;
        }
        if(outn>4) write(1,out,outn-4);
        if(outn>=4) memcpy(&st,out+outn-4,4);
        return (st>=0 && st<=255)?st:1;
    }
    fprintf(stderr,"usage\n"); return 2;
}
